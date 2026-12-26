from __future__ import annotations

import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import discord

BOT_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BOT_ROOT))

from services.orders import DiscordOrderService, OrderManagementView


class FakeApi:
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict]] = []
        self.result = {"success": True, "data": {"order": {"orderId": "CMD-01", "status": "ACCEPTED", "assignedToId": "member-1", "assignedToName": "Artisan"}}}
        self.error: Exception | None = None

    async def post(self, path: str, payload: dict) -> dict:
        self.calls.append((path, payload))
        if self.error:
            raise self.error
        return self.result


def interaction():
    embed = discord.Embed(title="Commande")
    embed.add_field(name="Statut", value="🟡 En attente", inline=True)
    message = SimpleNamespace(embeds=[embed], edit=AsyncMock())
    return SimpleNamespace(
        user=SimpleNamespace(id=123456789012345678),
        channel_id=223456789012345678,
        message=message,
        response=SimpleNamespace(defer=AsyncMock()),
        followup=SimpleNamespace(send=AsyncMock()),
    )


class OrderActionTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.api = FakeApi()
        self.service = DiscordOrderService(SimpleNamespace(get_guild=lambda _id: None), self.api, 1, "https://pacte.example")  # type: ignore[arg-type]

    async def test_persistent_view_has_stable_action_ids_and_dynamic_next_action(self) -> None:
        persistent = OrderManagementView(self.service)
        self.assertTrue(persistent.is_persistent())
        self.assertEqual(
            [item.custom_id for item in persistent.children],
            [
                "pacte:order-action:claim",
                "pacte:order-action:accept",
                "pacte:order-action:start",
                "pacte:order-action:ready",
                "pacte:order-action:complete",
            ],
        )
        pending = OrderManagementView(self.service, {"status": "PENDING", "assignedToId": "member-1"})
        unassigned = OrderManagementView(self.service, {"status": "PENDING"})
        accepted = OrderManagementView(self.service, {"status": "ACCEPTED"})
        in_progress = OrderManagementView(self.service, {"status": "IN_PROGRESS"})
        ready = OrderManagementView(self.service, {"status": "READY"})
        completed = OrderManagementView(self.service, {"status": "COMPLETED"})
        self.assertEqual([item.label for item in pending.children], ["Accepter"])
        self.assertEqual([item.label for item in unassigned.children], ["Prendre en charge"])
        self.assertEqual([item.label for item in accepted.children], ["Démarrer la fabrication"])
        self.assertEqual([item.label for item in in_progress.children], ["Marquer prête"])
        self.assertEqual([item.label for item in ready.children], ["Terminer la commande"])
        self.assertEqual(completed.children, [])

    async def test_action_callback_defers_calls_internal_backend_and_updates_embed_and_controls(self) -> None:
        view = OrderManagementView(self.service, {"status": "PENDING", "assignedToId": "member-1"})
        request = interaction()
        await view.children[0].callback(request)
        request.response.defer.assert_awaited_once_with(ephemeral=True, thinking=True)
        self.assertEqual(self.api.calls, [(
            "/factions/internal/bot/orders/actions",
            {"discordId": "123456789012345678", "channelId": "223456789012345678", "action": "ACCEPT"},
        )])
        request.message.edit.assert_awaited_once()
        next_view = request.message.edit.await_args.kwargs["view"]
        self.assertEqual([item.label for item in next_view.children], ["Démarrer la fabrication"])
        embed = request.message.edit.await_args.kwargs["embed"]
        fields = {field.name: field.value for field in embed.fields}
        self.assertEqual(fields["Statut"], "🟠 Acceptée")
        self.assertEqual(fields["Artisan responsable"], "Artisan")
        request.followup.send.assert_awaited_once_with("Commande acceptée.", ephemeral=True)

    async def test_backend_rejection_does_not_remove_or_delete_order_channel(self) -> None:
        self.api.error = RuntimeError("rejected")
        view = OrderManagementView(self.service)
        request = interaction()
        await view.children[0].callback(request)
        request.response.defer.assert_awaited_once()
        request.message.edit.assert_not_awaited()
        request.followup.send.assert_awaited_once()


if __name__ == "__main__":
    unittest.main()
