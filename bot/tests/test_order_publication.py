from __future__ import annotations

import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import discord

BOT_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BOT_ROOT))

from api.client import PacteApiError
from services.orders import DiscordOrderService, OrderManagementView


FACTIONS = [
    {"factionId": "domaine-du-chene", "name": "Domaine du Chêne", "icon": "🌳", "orderChannelId": "1549033248535879720", "leaderRoleId": "1523341164558946335", "memberRoleIds": []},
    {"factionId": "guilde-des-artisans", "name": "Guilde des Artisans", "icon": "⚒️", "orderChannelId": "1549033519433515099", "leaderRoleId": "1543357652933804062", "memberRoleIds": []},
    {"factionId": "confrerie-de-lepee", "name": "Confrérie de l'Épée", "icon": "⚔️", "orderChannelId": "1549033666041217114", "leaderRoleId": "1543358103347531886", "memberRoleIds": []},
]


class FakeMessage:
    def __init__(self, message_id: int, embed: discord.Embed, view=None) -> None:
        self.id = message_id
        self.embeds = [embed]
        self.view = view
        self.edit = AsyncMock()


class FakeCategory:
    def __init__(self, category_id: int) -> None:
        self.id = category_id
        self.permissions_for = lambda _member: SimpleNamespace(view_channel=True, manage_channels=True)


class FakeThread:
    def __init__(self, thread_id: int, name: str, parent_id: int) -> None:
        self.id = thread_id
        self.name = name
        self.parent_id = parent_id
        self.archived = False
        self.jump_url = f"https://discord.com/channels/123456789012345678/{thread_id}"
        self.messages: list[FakeMessage] = []
        self.add_user = AsyncMock()
        self.edit = AsyncMock()

    async def history(self, *, limit: int, oldest_first: bool):
        for message in self.messages[:limit]:
            yield message

    async def send(self, *, embed: discord.Embed, view=None) -> FakeMessage:
        message = FakeMessage(1549033519433515101 + len(self.messages), embed, view)
        self.messages.append(message)
        return message


class FakeTextChannel(discord.TextChannel):
    @property
    def jump_url(self):
        return f"https://discord.com/channels/123456789012345678/{self.id}"

    @property
    def category(self):
        return self._fake_category

    @property
    def category_id(self):
        return self._fake_category.id

    @property
    def threads(self):
        return self._fake_threads


def make_text_channel(channel_id: int, category: FakeCategory, name: str, topic: str = "") -> FakeTextChannel:
    channel = object.__new__(FakeTextChannel)
    channel.id = channel_id
    channel.name = name
    channel.topic = topic
    channel._fake_category = category
    channel._fake_threads = []
    channel.messages = []
    channel.permissions_for = lambda _member: SimpleNamespace(
        view_channel=True,
        read_message_history=True,
        embed_links=True,
        send_messages=True,
        manage_channels=True,
        manage_threads=True,
        send_messages_in_threads=True,
        create_public_threads=True,
        create_private_threads=True,
    )
    channel.delete = AsyncMock()
    channel.edit = AsyncMock()

    async def archived_threads(*, private: bool, joined: bool, limit: int | None):
        if False:
            yield None

    channel.archived_threads = archived_threads

    async def history(*, limit: int, oldest_first: bool):
        for message in channel.messages[:limit]:
            yield message

    async def send(*, embed: discord.Embed, view=None) -> FakeMessage:
        message = FakeMessage(1549033519433515101 + len(channel.messages), embed, view)
        channel.messages.append(message)
        return message

    async def fetch_message(message_id: int) -> FakeMessage:
        return next(message for message in channel.messages if message.id == message_id)

    channel.history = history
    channel.send = AsyncMock(side_effect=send)
    channel.fetch_message = fetch_message
    return channel


class FakeApi:
    def __init__(self) -> None:
        self.post_calls: list[tuple[str, dict]] = []
        self.post_error: Exception | None = None
        self.active_orders: list[dict] = []
        self.pending_orders: list[dict] = []

    async def get(self, path: str) -> dict:
        if path == "/factions/internal/bot/factions":
            return {"success": True, "data": {"factions": FACTIONS}}
        if path == "/factions/internal/bot/active-orders":
            return {"success": True, "data": {"orders": self.active_orders}}
        if path == "/factions/internal/bot/pending-orders":
            return {"success": True, "data": {"orders": self.pending_orders}}
        raise AssertionError(f"Unexpected API path: {path}")

    async def post(self, path: str, payload: dict) -> dict:
        self.post_calls.append((path, payload))
        if self.post_error:
            raise self.post_error
        return {"success": True}


def make_service():
    category = FakeCategory(987654321012345678)
    channels = {
        int(faction["orderChannelId"]): make_text_channel(
            int(faction["orderChannelId"]), category, "comptoir-des-commandes"
        )
        for faction in FACTIONS
    }
    guild = SimpleNamespace(
        id=123456789012345678,
        me=object(),
        default_role=object(),
        channels=list(channels.values()),
        get_channel=lambda channel_id: channels.get(channel_id),
        fetch_channel=lambda channel_id: channels.get(channel_id),
        get_member=lambda _member_id: None,
        get_role=lambda _role_id: None,
    )
    created: list[FakeTextChannel] = []
    all_channels = list(channels.values())
    raw_channel_rows: list[dict] = []

    async def create_text_channel(**kwargs):
        created_channel = make_text_channel(1549033519433515200 + len(created), kwargs["category"], kwargs["name"], kwargs["topic"])
        created.append(created_channel)
        all_channels.append(created_channel)
        guild.channels.append(created_channel)
        return created_channel

    async def fetch_channels():
        raise discord.InvalidData("Unknown channel type 20")

    async def get_raw_channels(_guild_id: int):
        return [
            {
                "id": str(channel.id),
                "type": 0,
                "parent_id": str(channel.category_id),
                "topic": channel.topic,
            }
            for channel in guild.channels
        ] + raw_channel_rows

    guild._state = SimpleNamespace(http=SimpleNamespace(get_all_guild_channels=AsyncMock(side_effect=get_raw_channels)))

    guild.create_text_channel = AsyncMock(side_effect=create_text_channel)
    guild.fetch_channels = AsyncMock(side_effect=fetch_channels)

    async def fetch_channel(channel_id: int):
        return next((channel for channel in all_channels if channel.id == channel_id), None)

    bot = SimpleNamespace(get_guild=lambda _guild_id: guild, fetch_channel=fetch_channel)
    api = FakeApi()
    service = DiscordOrderService(bot, api, 123456789012345678, "https://pacte.example")
    return service, api, channels, guild, created, raw_channel_rows


class OrderPublicationTests(unittest.IsolatedAsyncioTestCase):
    def order(self, faction_id: str, sequence: int = 1) -> dict:
        return {
            "id": "internal-id",
            "orderId": "CMD-TEST-01",
            "sequenceNumber": sequence,
            "faction": {"factionId": faction_id, "name": next(f["name"] for f in FACTIONS if f["factionId"] == faction_id)},
            "item": {"itemId": "iron_sword", "name": "Épée en fer", "quantity": 3},
            "items": [{"itemId": "iron_sword", "name": "Épée en fer", "quantity": 3}],
            "recipeIngredients": [{"itemId": "iron", "name": "Lingot de fer", "quantity": 6}],
            "kind": "CRAFT",
            "visibility": "PUBLIC",
            "status": "PENDING",
        }

    async def publish(self, service: DiscordOrderService, order: dict):
        user = SimpleNamespace(id=123456789012345678, name="membre", display_name="Membre Pacte")
        return await service.publish_created_order(order, user)  # type: ignore[arg-type]

    async def test_creates_text_channel_under_common_category_using_backend_sequence(self) -> None:
        service, api, _channels, guild, created, _raw_rows = make_service()
        for faction in FACTIONS:
            order = self.order(faction["factionId"], 1)
            order["orderId"] = f"CMD-{faction['factionId']}"
            result = await self.publish(service, order)
            self.assertTrue(result["ok"])
            call = guild.create_text_channel.await_args
            self.assertEqual(call.kwargs["name"], "commande-001")
            self.assertEqual(call.kwargs["category"].id, 987654321012345678)
            self.assertEqual(call.kwargs["topic"], f"Pacte order: {order['orderId']}")
        self.assertEqual(len(created), 3)
        self.assertEqual(len(api.post_calls), 3)

    async def test_initial_message_contains_order_data_and_backend_link_uses_existing_contract(self) -> None:
        service, api, channels, _guild, created, _raw_rows = make_service()
        faction = FACTIONS[1]
        result = await self.publish(service, self.order(faction["factionId"], 12))
        order_channel = created[0]
        embed = order_channel.messages[0].embeds[0]
        fields = {field.name: field.value for field in embed.fields}
        self.assertTrue(result["threadUrl"].startswith("https://discord.com/channels/"))
        self.assertEqual(order_channel.name, "commande-012")
        self.assertEqual(fields["Commande"], "CMD-TEST-01")
        self.assertEqual(fields["Faction"], "Guilde des Artisans")
        self.assertEqual(fields["Numéro séquentiel"], "#012")
        self.assertEqual(fields["Demandeur"], "Membre Pacte")
        self.assertIn("3 ×", fields["Demande"])
        self.assertIn("Épée en fer", fields["Demande"])
        self.assertIn("6 × Lingot de fer", fields["Recette — ingrédients nécessaires"])
        self.assertIn("En attente", fields["Statut"])
        link = api.post_calls[0][1]
        self.assertEqual(link["parentChannelId"], faction["orderChannelId"])
        self.assertEqual(link["threadId"], str(order_channel.id))
        self.assertNotEqual(link["threadId"], link["parentChannelId"])
        self.assertIn(int(faction["orderChannelId"]), channels)
        self.assertIsInstance(order_channel.messages[0].view, OrderManagementView)
        self.assertTrue(order_channel.messages[0].view.is_persistent())
        self.assertEqual([item.label for item in order_channel.messages[0].view.children], ["Prendre en charge"])

    async def test_retry_after_link_failure_finds_existing_channel_and_message(self) -> None:
        service, api, _channels, guild, created, _raw_rows = make_service()
        faction = FACTIONS[0]
        order = self.order(faction["factionId"])
        api.pending_orders = [{"orderId": order["orderId"]}]
        api.post_error = PacteApiError("Backend temporairement indisponible", 502)
        first = await self.publish(service, order)
        self.assertFalse(first["ok"])
        self.assertEqual(len(created), 1)
        self.assertEqual(len(created[0].messages), 1)

        api.post_error = None
        service._known_channels_by_order.clear()
        second = await self.publish(service, order)
        self.assertTrue(second["ok"])
        self.assertEqual(guild.create_text_channel.await_count, 1)
        self.assertEqual(len(created[0].messages), 1)
        self.assertEqual(len(api.post_calls), 2)

    async def test_retry_after_creation_timeout_recovers_channel_by_topic_marker(self) -> None:
        service, api, _channels, guild, created, _raw_rows = make_service()
        order = self.order(FACTIONS[0]["factionId"])
        create = guild.create_text_channel.side_effect

        async def create_then_timeout(**kwargs):
            await create(**kwargs)
            raise RuntimeError("response lost after Discord created channel")

        guild.create_text_channel.side_effect = create_then_timeout
        failed = await self.publish(service, order)
        self.assertFalse(failed["ok"])
        self.assertEqual(len(created), 1)
        guild.create_text_channel.side_effect = create
        recovered = await self.publish(service, order)
        self.assertTrue(recovered["ok"])
        self.assertEqual(guild.create_text_channel.await_count, 1)
        self.assertEqual(len(created), 1)
        self.assertEqual(len(created[0].messages), 1)
        self.assertEqual(len(api.post_calls), 1)

    async def test_unknown_channel_type_does_not_break_raw_recovery_of_existing_text_channel(self) -> None:
        service, api, _channels, guild, created, raw_rows = make_service()
        order = self.order(FACTIONS[0]["factionId"])
        marker = f"Pacte order: {order['orderId']}"
        recovered = make_text_channel(1568041254049153031, guild.channels[0].category, "commande-001", marker)
        guild._available_channels = [recovered]
        raw_rows.extend([
            {"id": "1568041254049153000", "type": 20, "parent_id": str(recovered.category_id), "topic": "unrelated"},
            {"id": str(recovered.id), "type": 0, "parent_id": str(recovered.category_id), "topic": marker},
        ])
        original_fetch = service.bot.fetch_channel

        async def fetch_channel(channel_id: int):
            if channel_id == recovered.id:
                return recovered
            return await original_fetch(channel_id)

        service.bot.fetch_channel = fetch_channel
        result = await self.publish(service, order)
        self.assertTrue(result["ok"])
        self.assertEqual(result["threadId"], str(recovered.id))
        self.assertEqual(len(created), 0)
        self.assertEqual(len(recovered.messages), 1)
        guild.fetch_channels.assert_not_awaited()
        self.assertEqual(guild._state.http.get_all_guild_channels.await_count, 1)
        self.assertEqual(api.post_calls[0][1]["threadId"], str(recovered.id))

    async def test_uncertain_backend_link_response_is_reconciled_without_duplicate_channel(self) -> None:
        service, api, _channels, _guild, created, _raw_rows = make_service()
        order = self.order(FACTIONS[0]["factionId"])
        api.active_orders = [{
            "orderId": order["orderId"],
            "discordParentChannelId": FACTIONS[0]["orderChannelId"],
            "discordThreadId": "1549033519433515200",
            "discordMessageId": "1549033519433515101",
        }]
        api.post_error = PacteApiError("Réponse perdue après écriture", 502)
        result = await self.publish(service, order)
        self.assertTrue(result["ok"])
        self.assertEqual(len(created), 1)
        self.assertEqual(len(created[0].messages), 1)
        self.assertEqual(len(api.post_calls), 1)

    async def test_status_sync_updates_dedicated_channel_message(self) -> None:
        service, api, _channels, _guild, created, _raw_rows = make_service()
        order = self.order(FACTIONS[0]["factionId"])
        await self.publish(service, order)
        channel = created[0]
        api.active_orders = [{
            "orderId": order["orderId"],
            "discordThreadId": str(channel.id),
            "discordMessageId": str(channel.messages[0].id),
            "status": "IN_PROGRESS",
        }]
        await service.sync_active_statuses()
        self.assertEqual(channel.messages[0].edit.await_count, 1)
        embed = channel.messages[0].edit.await_args.kwargs["embed"]
        self.assertIn("En cours", {field.name: field.value for field in embed.fields}["Statut"])

    async def test_completed_dedicated_channel_is_deleted_then_archived_in_backend(self) -> None:
        service, api, _channels, _guild, created, _raw_rows = make_service()
        order = self.order(FACTIONS[0]["factionId"])
        await self.publish(service, order)
        channel = created[0]
        api.active_orders = [{
            "orderId": order["orderId"],
            "discordThreadId": str(channel.id),
            "discordMessageId": str(channel.messages[0].id),
            "status": "COMPLETED",
        }]
        await service.sync_active_statuses()
        channel.delete.assert_awaited_once()
        self.assertEqual(api.post_calls[-1], (
            f"/factions/internal/bot/orders/{order['orderId']}/archive",
            {},
        ))

    async def test_existing_legacy_thread_is_reused_and_not_replaced(self) -> None:
        service, api, channels, _guild, created, _raw_rows = make_service()
        faction = FACTIONS[0]
        parent = channels[int(faction["orderChannelId"])]
        legacy = FakeThread(123123123123123123, "Domaine du Chêne #001", parent.id)
        parent.threads.append(legacy)
        order = self.order(faction["factionId"])
        result = await self.publish(service, order)
        self.assertTrue(result["ok"])
        self.assertEqual(len(created), 0)
        self.assertEqual(len(legacy.messages), 1)
        self.assertEqual(api.post_calls[0][1]["threadId"], str(legacy.id))

    async def test_missing_category_permissions_prevent_channel_creation(self) -> None:
        service, api, _channels, guild, _created, _raw_rows = make_service()
        parent = guild.channels[0]
        parent.category.permissions_for = lambda _member: SimpleNamespace(view_channel=True, manage_channels=False)
        result = await self.publish(service, self.order(FACTIONS[0]["factionId"]))
        self.assertFalse(result["ok"])
        guild.create_text_channel.assert_not_awaited()
        self.assertEqual(api.post_calls, [])


if __name__ == "__main__":
    unittest.main()
