from __future__ import annotations

import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import discord

BOT_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BOT_ROOT))

from services.order_interactions import OrderInteractionService, OrderPanelView, OrderSearchModal
from services.order_panel import PANEL_MARKER, OrderPanelService


class FakeApi:
    def __init__(self) -> None:
        self.message_id: str | None = None
        self.lease = False
        self.get_calls: list[str] = []
        self.post_calls: list[tuple[str, dict]] = []

    async def get(self, path: str) -> dict:
        self.get_calls.append(path)
        if path.endswith("/factions"):
            return {"success": True, "data": {"factions": [
                {"factionId": faction_id, "orderChannelId": "1549033248535879720"}
                for faction_id in (
                    "domaine-du-chene", "guilde-des-artisans", "confrerie-de-lepee"
                )
            ]}}
        return {"success": True, "data": {"panel": {
            "channelId": "1549033248535879720",
            "messageId": self.message_id,
        } if self.message_id else None}}

    async def post(self, path: str, payload: dict) -> dict:
        self.post_calls.append((path, payload))
        if path.endswith("/claim"):
            if self.lease:
                raise RuntimeError("PANEL_BUSY")
            self.lease = True
        if path.endswith("/complete"):
            self.message_id = payload["messageId"]
            self.lease = False
        if path.endswith("/release"):
            self.lease = False
        return {"success": True, "data": {}}


class FakeChannel:
    def __init__(self) -> None:
        self.id = 1549033248535879720
        self.messages: list[SimpleNamespace] = []
        self.send_calls = 0
        self.permissions = SimpleNamespace(
            view_channel=True,
            read_message_history=True,
            send_messages=True,
            embed_links=True,
            create_public_threads=True,
            send_messages_in_threads=True,
        )

    def permissions_for(self, _member):
        return self.permissions

    async def fetch_message(self, message_id: int):
        for message in self.messages:
            if message.id == message_id:
                return message
        raise discord.NotFound(SimpleNamespace(status=404, reason="Not Found"), "not found")

    async def history(self, *, limit: int, oldest_first: bool):
        for message in reversed(self.messages):
            yield message

    async def send(self, *, embed, view, allowed_mentions):
        self.send_calls += 1
        message = SimpleNamespace(
            id=1549033248535879800 + self.send_calls,
            author=SimpleNamespace(bot=True),
            embeds=[embed],
            view=view,
            jump_url="https://discord.test/panel",
            edit=AsyncMock(),
        )
        self.messages.append(message)
        return message


class OrderPanelTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.channel = FakeChannel()
        self.registered_views = []
        self.guild = SimpleNamespace(
            id=123,
            me=object(),
            get_channel=lambda _channel_id: self.channel,
            fetch_channel=AsyncMock(return_value=self.channel),
        )
        self.bot = SimpleNamespace(
            get_guild=lambda _guild_id: self.guild,
            add_view=self.registered_views.append,
        )
        self.api = FakeApi()
        self.orders = SimpleNamespace()
        self.service = OrderPanelService(self.bot, self.api, 123, self.orders)  # type: ignore[arg-type]
        self.original_text_channel = discord.TextChannel
        discord.TextChannel = FakeChannel  # type: ignore[assignment,misc]

    async def asyncTearDown(self) -> None:
        discord.TextChannel = self.original_text_channel  # type: ignore[assignment,misc]

    async def test_persistent_view_has_three_stable_buttons_and_direct_faction_routes(self) -> None:
        view = OrderPanelView(self.orders)  # type: ignore[arg-type]
        self.assertIsNone(view.timeout)
        self.assertEqual(
            [button.custom_id for button in view.children],
            [
                "pacte:order-panel:domaine-du-chene",
                "pacte:order-panel:guilde-des-artisans",
                "pacte:order-panel:confrerie-de-lepee",
            ],
        )
        user = SimpleNamespace(id=42)
        for name, faction_id in (
            ("domaine", "domaine-du-chene"),
            ("artisans", "guilde-des-artisans"),
            ("confrerie", "confrerie-de-lepee"),
        ):
            interaction = SimpleNamespace(user=user, response=SimpleNamespace(send_modal=AsyncMock()))
            await getattr(view, name).callback(interaction)
            modal = interaction.response.send_modal.await_args.args[0]
            self.assertEqual(modal.faction_id, faction_id)
            self.assertEqual(modal.owner_id, 42)

    async def test_registration_creates_one_dispatchable_persistent_view(self) -> None:
        registered = []
        bot = SimpleNamespace(add_view=registered.append)
        service = OrderPanelService(bot, self.api, 123, self.orders)  # type: ignore[arg-type]
        first_view = service.register_persistent_view()
        second_view = service.register_persistent_view()
        self.assertEqual(len(registered), 1)
        registered_view = registered[0]
        self.assertIs(first_view, second_view)
        self.assertIs(service.view, registered_view)
        self.assertIsInstance(registered_view, OrderPanelView)
        self.assertIsNone(registered_view.timeout)
        stopped_future = registered_view._BaseView__stopped
        self.assertIsNotNone(stopped_future)
        self.assertFalse(stopped_future.done())

    async def test_service_constructed_before_loop_creates_view_inside_loop(self) -> None:
        self.assertIsNone(self.service.view)
        await self.service.ensure_panel()
        self.assertIsNotNone(self.service.view)
        self.assertEqual(self.registered_views, [self.service.view])
        stopped_future = self.service.view._BaseView__stopped
        self.assertIsNotNone(stopped_future)
        self.assertFalse(stopped_future.done())

    async def test_unlinked_member_cannot_search_or_continue_from_panel(self) -> None:
        class Members:
            async def find_by_discord_id(self, _discord_id: int):
                return None

        api = FakeApi()
        service = OrderInteractionService(api, Members())  # type: ignore[arg-type]
        modal = OrderSearchModal(service, 42, "domaine-du-chene")
        modal.query._value = "Bois"
        interaction = SimpleNamespace(
            user=SimpleNamespace(id=42),
            response=SimpleNamespace(defer=AsyncMock(), send_message=AsyncMock()),
            followup=SimpleNamespace(send=AsyncMock()),
        )
        await modal.on_submit(interaction)
        self.assertEqual(api.get_calls, [])
        self.assertIn("Aucun compte Pacte", interaction.followup.send.await_args.args[0])

    async def test_startup_creates_once_and_reuses_saved_message_after_restart(self) -> None:
        await self.service.ensure_panel()
        self.assertEqual(self.channel.send_calls, 1)
        self.assertIn(PANEL_MARKER, self.channel.messages[0].embeds[0].footer.text)
        self.assertIs(self.channel.messages[0].view, self.service.view)
        await self.service.ensure_panel()
        self.assertEqual(self.channel.send_calls, 1)
        self.assertIs(self.channel.messages[0].edit.await_args.kwargs["view"], self.service.view)
        self.assertEqual(sum(path.endswith("/claim") for path, _ in self.api.post_calls), 1)

    async def test_deleted_panel_is_recreated_once_and_relinked(self) -> None:
        await self.service.ensure_panel()
        old_message = self.channel.messages.pop()
        self.api.message_id = str(old_message.id)
        await self.service.ensure_panel()
        self.assertEqual(self.channel.send_calls, 2)
        self.assertEqual(self.api.message_id, str(self.channel.messages[0].id))

    async def test_repeated_concurrent_ready_calls_do_not_duplicate_panel(self) -> None:
        await __import__("asyncio").gather(
            self.service.ensure_panel(), self.service.ensure_panel(), self.service.ensure_panel()
        )
        self.assertEqual(self.channel.send_calls, 1)

    async def test_two_bot_instances_share_backend_claim_and_do_not_duplicate(self) -> None:
        second_instance = OrderPanelService(self.bot, self.api, 123, self.orders)  # type: ignore[arg-type]
        await __import__("asyncio").gather(
            self.service.ensure_panel(), second_instance.ensure_panel()
        )
        self.assertEqual(self.channel.send_calls, 1)

    async def test_shared_channel_is_required(self) -> None:
        original_get = self.api.get

        async def different_channels(path: str) -> dict:
            result = await original_get(path)
            if path.endswith("/factions"):
                result["data"]["factions"][1]["orderChannelId"] = "1549033519433515099"
            return result

        self.api.get = different_channels  # type: ignore[method-assign]
        await self.service.ensure_panel()
        self.assertEqual(self.channel.send_calls, 0)
        self.assertFalse(any(path.endswith("/claim") for path, _ in self.api.post_calls))


if __name__ == "__main__":
    unittest.main()
