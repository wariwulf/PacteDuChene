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
from services.orders import DiscordOrderService


FACTIONS = [
    {"factionId": "domaine-du-chene", "name": "Domaine du Chêne", "icon": "🌳", "orderChannelId": "1549033248535879720", "leaderRoleId": "1523341164558946335"},
    {"factionId": "guilde-des-artisans", "name": "Guilde des Artisans", "icon": "⚒️", "orderChannelId": "1549033519433515099", "leaderRoleId": "1543357652933804062"},
    {"factionId": "confrerie-de-lepee", "name": "Confrérie de l'Épée", "icon": "⚔️", "orderChannelId": "1549033666041217114", "leaderRoleId": "1543358103347531886"},
]


class FakeMessage:
    def __init__(self, message_id: int, embed: discord.Embed) -> None:
        self.id = message_id
        self.embeds = [embed]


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

    async def send(self, *, embed: discord.Embed) -> FakeMessage:
        message = FakeMessage(1549033519433515101 + len(self.messages), embed)
        self.messages.append(message)
        return message


class FakeTextChannel(discord.TextChannel):
    @property
    def threads(self):
        return self._fake_threads


def make_channel(channel_id: int):
    channel = object.__new__(FakeTextChannel)
    channel.id = channel_id
    channel._fake_threads = []
    channel._fake_archived_threads = []
    channel.permissions_for = lambda _member: SimpleNamespace(
        view_channel=True,
        read_message_history=True,
        embed_links=True,
        send_messages_in_threads=True,
        create_public_threads=True,
        create_private_threads=True,
        manage_threads=True,
    )

    async def archived_threads(*, private: bool, joined: bool, limit: int | None):
        for thread in channel._fake_archived_threads:
            yield thread

    channel.archived_threads = archived_threads

    async def create_thread(*, name: str, type: discord.ChannelType, auto_archive_duration: int, reason: str):
        thread = FakeThread(1549033519433515200 + len(channel.threads), name, channel.id)
        channel.threads.append(thread)
        return thread

    channel.create_thread = AsyncMock(side_effect=create_thread)
    return channel


class FakeApi:
    def __init__(self, channels: dict[int, FakeTextChannel]) -> None:
        self.channels = channels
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
    channels = {int(faction["orderChannelId"]): make_channel(int(faction["orderChannelId"])) for faction in FACTIONS}
    guild = SimpleNamespace(
        me=object(),
        get_channel=lambda channel_id: channels.get(channel_id),
        fetch_channel=lambda channel_id: channels.get(channel_id),
        get_member=lambda _member_id: None,
        get_role=lambda _role_id: None,
    )

    async def fetch_channel(channel_id: int):
        return channels.get(channel_id)

    guild.fetch_channel = fetch_channel
    bot = SimpleNamespace(get_guild=lambda _guild_id: guild)
    api = FakeApi(channels)
    return DiscordOrderService(bot, api, 123456789012345678, "https://pacte.example"), api, channels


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

    async def test_creates_one_thread_with_faction_and_backend_sequence_title(self) -> None:
        service, api, channels = make_service()
        for faction in FACTIONS:
            order = self.order(faction["factionId"], 1)
            order["orderId"] = f"CMD-{faction['factionId']}"
            result = await self.publish(service, order)
            channel = channels[int(faction["orderChannelId"])]
            self.assertTrue(result["ok"])
            self.assertEqual(channel.create_thread.await_args.kwargs["name"], f"{faction['name']} #001")
        self.assertEqual(len(api.post_calls), 3)

    async def test_initial_message_contains_order_requester_item_and_backend_recipe_data(self) -> None:
        service, api, channels = make_service()
        faction = FACTIONS[1]
        result = await self.publish(service, self.order(faction["factionId"], 12))
        channel = channels[int(faction["orderChannelId"])]
        thread = channel.threads[0]
        embed = thread.messages[0].embeds[0]
        fields = {field.name: field.value for field in embed.fields}
        self.assertTrue(result["threadUrl"].startswith("https://discord.com/channels/"))
        self.assertEqual(thread.name, "Guilde des Artisans #012")
        self.assertEqual(fields["Commande"], "CMD-TEST-01")
        self.assertEqual(fields["Faction"], "Guilde des Artisans")
        self.assertEqual(fields["Numéro séquentiel"], "#012")
        self.assertEqual(fields["Demandeur"], "Membre Pacte")
        self.assertIn("3 ×", fields["Demande"])
        self.assertIn("Épée en fer", fields["Demande"])
        self.assertIn("6 × Lingot de fer", fields["Recette — ingrédients nécessaires"])
        self.assertIn("En attente", fields["Statut"])
        self.assertEqual(api.post_calls[0][1]["parentChannelId"], faction["orderChannelId"])

    async def test_thread_creation_failure_leaves_order_for_existing_pending_poll(self) -> None:
        service, api, channels = make_service()
        faction = FACTIONS[0]
        channel = channels[int(faction["orderChannelId"])]
        successful_create = channel.create_thread.side_effect
        channel.create_thread.side_effect = RuntimeError("Discord unavailable")
        order = self.order(faction["factionId"])
        first = await self.publish(service, order)
        self.assertFalse(first["ok"])
        self.assertEqual(api.post_calls, [])

        channel.create_thread.side_effect = successful_create
        retry = await self.publish(service, order)
        self.assertTrue(retry["ok"])
        self.assertEqual(channel.create_thread.await_count, 2)
        self.assertEqual(len(channel.threads), 1)
        self.assertEqual(channel.threads[0].name, "Domaine du Chêne #001")

    async def test_failed_backend_link_reuses_thread_and_message_without_duplicate(self) -> None:
        service, api, channels = make_service()
        faction = FACTIONS[2]
        channel = channels[int(faction["orderChannelId"])]
        order = self.order(faction["factionId"], 8)
        api.pending_orders = [{"orderId": order["orderId"]}]
        api.post_error = PacteApiError("Backend temporairement indisponible", 502)
        first = await self.publish(service, order)
        self.assertFalse(first["ok"])
        self.assertEqual(len(channel.threads), 1)
        self.assertEqual(len(channel.threads[0].messages), 1)

        api.post_error = None
        second = await self.publish(service, order)
        self.assertTrue(second["ok"])
        self.assertEqual(channel.create_thread.await_count, 1)
        self.assertEqual(len(channel.threads[0].messages), 1)
        self.assertEqual(len(api.post_calls), 2)

    async def test_retry_finds_an_archived_thread_and_finishes_link_without_new_message(self) -> None:
        service, api, channels = make_service()
        faction = FACTIONS[2]
        channel = channels[int(faction["orderChannelId"])]
        order = self.order(faction["factionId"], 8)
        api.pending_orders = [{"orderId": order["orderId"]}]
        api.post_error = PacteApiError("Backend temporairement indisponible", 502)
        first = await self.publish(service, order)
        self.assertFalse(first["ok"])

        thread = channel.threads.pop()
        thread.archived = True
        channel._fake_archived_threads.append(thread)
        service._known_threads_by_order.clear()
        api.post_error = None
        retry = await self.publish(service, order)
        self.assertTrue(retry["ok"])
        self.assertEqual(channel.create_thread.await_count, 1)
        self.assertEqual(len(thread.messages), 1)
        self.assertEqual(len(api.post_calls), 2)

    async def test_lost_backend_link_response_is_reconciled_without_reposting_message(self) -> None:
        service, api, channels = make_service()
        faction = FACTIONS[0]
        channel = channels[int(faction["orderChannelId"])]
        order = self.order(faction["factionId"], 3)
        api.active_orders = [{
            "orderId": order["orderId"],
            "discordParentChannelId": faction["orderChannelId"],
            "discordThreadId": "1549033519433515200",
            "discordMessageId": "1549033519433515101",
        }]
        api.post_error = PacteApiError("Réponse perdue après écriture", 502)
        result = await self.publish(service, order)
        self.assertTrue(result["ok"])
        self.assertEqual(len(channel.threads), 1)
        self.assertEqual(len(channel.threads[0].messages), 1)
        self.assertEqual(channel.create_thread.await_count, 1)

    async def test_missing_permissions_prevent_thread_creation(self) -> None:
        service, api, channels = make_service()
        faction = FACTIONS[0]
        channel = channels[int(faction["orderChannelId"])]
        channel.permissions_for = lambda _member: SimpleNamespace(
            view_channel=True,
            read_message_history=False,
            embed_links=True,
            send_messages_in_threads=True,
            create_public_threads=True,
            create_private_threads=True,
            manage_threads=False,
        )
        result = await self.publish(service, self.order(faction["factionId"]))
        self.assertFalse(result["ok"])
        channel.create_thread.assert_not_awaited()
        self.assertEqual(api.post_calls, [])


if __name__ == "__main__":
    unittest.main()
