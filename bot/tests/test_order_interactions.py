from __future__ import annotations

import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlparse

BOT_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BOT_ROOT))

from api.client import PacteApiError
from services.order_interactions import (
    OrderConfirmationView,
    OrderInteractionService,
    OrderItemSelect,
    OrderItemsView,
    OrderSearchAgainView,
    QuantityModal,
    parse_quantity,
)


class FakeApi:
    def __init__(self) -> None:
        self.get_result: dict = {"success": True, "data": {"items": []}}
        self.post_result: dict = {"success": True, "data": {"order": {"orderId": "CMD-123", "sequenceNumber": 1}}}
        self.get_error: Exception | None = None
        self.post_error: Exception | None = None
        self.get_calls: list[str] = []
        self.post_calls: list[tuple[str, dict]] = []

    async def get(self, path: str) -> dict:
        self.get_calls.append(path)
        if self.get_error:
            raise self.get_error
        return self.get_result

    async def post(self, path: str, payload: dict) -> dict:
        self.post_calls.append((path, payload))
        if self.post_error:
            raise self.post_error
        return self.post_result


class FakeMembers:
    def __init__(self, member=None, error=None) -> None:
        self.member = member
        self.error = error

    async def find_by_discord_id(self, discord_id: int):
        self.discord_id = discord_id
        if self.error:
            raise self.error
        return self.member


def interaction(user_id: int = 42):
    return SimpleNamespace(
        user=SimpleNamespace(id=user_id),
        response=SimpleNamespace(
            defer=AsyncMock(),
            send_message=AsyncMock(),
            send_modal=AsyncMock(),
            edit_message=AsyncMock(),
        ),
        followup=SimpleNamespace(send=AsyncMock()),
        message=None,
        original_response=AsyncMock(return_value=SimpleNamespace(edit=AsyncMock())),
    )


class OrderInteractionTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.api = FakeApi()
        self.members = FakeMembers()
        self.service = OrderInteractionService(self.api, self.members)  # type: ignore[arg-type]

    async def test_active_member_is_accepted_and_uses_discord_id(self) -> None:
        self.members.member = SimpleNamespace(status="ACTIVE")
        await self.service.require_active_member(42)
        self.assertEqual(self.members.discord_id, 42)

    async def test_unlinked_member_is_refused(self) -> None:
        with self.assertRaisesRegex(ValueError, "lié"):
            await self.service.require_active_member(42)

    async def test_suspended_member_is_refused(self) -> None:
        self.members.member = SimpleNamespace(status="SUSPENDED")
        with self.assertRaisesRegex(ValueError, "pas actif"):
            await self.service.require_active_member(42)

    async def test_search_transmits_faction_query_and_caps_results_at_25(self) -> None:
        self.api.get_result = {"success": True, "data": {"items": [
            {"itemId": f"item-{index}", "name": f"Objet {index}"} for index in range(30)
        ]}}
        items = await self.service.search_items("guilde-des-artisans", "épée & bouclier")
        request = urlparse(self.api.get_calls[0])
        self.assertEqual(request.path, "/internal/bot/paxdei/items/search")
        query = parse_qs(request.query)
        self.assertEqual(query["factionId"], ["guilde-des-artisans"])
        self.assertEqual(query["q"], ["épée & bouclier"])
        self.assertEqual(query["limit"], ["25"])
        self.assertEqual(len(items), 25)

    async def test_search_empty_results_are_preserved(self) -> None:
        self.assertEqual(await self.service.search_items("domaine-du-chene", "inexistant"), [])

    async def test_search_backend_errors_propagate(self) -> None:
        self.api.get_error = PacteApiError("Catalogue indisponible", 502)
        with self.assertRaises(PacteApiError):
            await self.service.search_items("domaine-du-chene", "bois")

    async def test_selection_keeps_catalog_item_id(self) -> None:
        view = OrderItemsView(self.service, 42, "domaine-du-chene", [{"itemId": "paxdei:real-item-9", "name": "Bois"}])
        select = next(child for child in view.children if isinstance(child, OrderItemSelect))
        self.assertEqual(select.options[0].value, "paxdei:real-item-9")
        select._values = ["paxdei:real-item-9"]
        chosen = interaction()
        await select.callback(chosen)
        modal = chosen.response.send_modal.await_args.args[0]
        self.assertIsInstance(modal, QuantityModal)
        self.assertEqual(modal.item_id, "paxdei:real-item-9")

    async def test_quantity_validation_bounds_and_integer_format(self) -> None:
        self.assertEqual(parse_quantity("1"), 1)
        self.assertEqual(parse_quantity("99999"), 99_999)
        for invalid in ("", "1.5", "0", "100000", "-1", "abc"):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                parse_quantity(invalid)

    async def test_quantity_modal_rejects_invalid_input_and_prepares_confirmation(self) -> None:
        invalid_modal = QuantityModal(self.service, 42, "domaine-du-chene", "wood", "Bois")
        invalid_modal.quantity._value = "1.5"
        invalid_interaction = interaction()
        await invalid_modal.on_submit(invalid_interaction)
        invalid_interaction.response.send_message.assert_awaited_once()

        valid_modal = QuantityModal(self.service, 42, "domaine-du-chene", "wood", "Bois")
        valid_modal.quantity._value = "25"
        valid_interaction = interaction()
        await valid_modal.on_submit(valid_interaction)
        valid_interaction.response.send_message.assert_awaited_once()
        confirmation = valid_interaction.response.send_message.await_args.kwargs["view"]
        self.assertIsInstance(confirmation, OrderConfirmationView)
        self.assertEqual(confirmation.quantity, 25)

    async def test_other_member_cannot_confirm(self) -> None:
        view = OrderConfirmationView(self.service, 42, "domaine-du-chene", "wood", "Bois", 2)
        other = interaction(user_id=99)
        await view.confirm.callback(other)
        other.response.send_message.assert_awaited_once()
        self.assertEqual(self.api.post_calls, [])

    async def test_expired_search_view_disables_controls_and_edits_notice(self) -> None:
        view = OrderSearchAgainView(self.service, 42, "domaine-du-chene")
        message = SimpleNamespace(edit=AsyncMock())
        view.message = message
        await view.on_timeout()
        self.assertTrue(view.children[0].disabled)
        message.edit.assert_awaited_once()
        self.assertIn("a expiré", message.edit.await_args.kwargs["content"])

    async def test_confirmation_sends_backend_fields_and_shows_reference(self) -> None:
        view = OrderConfirmationView(self.service, 42, "domaine-du-chene", "wood", "Bois", 2)
        request = interaction()
        await view.confirm.callback(request)
        self.assertEqual(self.api.post_calls, [(
            "/internal/bot/factions/domaine-du-chene/orders",
            {"discordId": "42", "itemId": "wood", "quantity": 2},
        )])
        message = request.followup.send.await_args.args[0]
        self.assertIn("CMD-123", message)
        self.assertIn("1", message)

    async def test_created_order_reports_thread_publication_failure_without_recreating_order(self) -> None:
        publisher = SimpleNamespace(publish_created_order=AsyncMock(return_value={"ok": False}))
        self.service.order_publisher = publisher
        view = OrderConfirmationView(self.service, 42, "domaine-du-chene", "wood", "Bois", 2)
        request = interaction()
        await view.confirm.callback(request)
        message = request.followup.send.await_args.args[0]
        self.assertIn("Commande créée", message)
        self.assertIn("reprendra sa publication", message)
        self.assertEqual(len(self.api.post_calls), 1)
        publisher.publish_created_order.assert_awaited_once()

    async def test_confirmation_is_single_submit_even_after_backend_error(self) -> None:
        self.api.post_error = PacteApiError("Erreur API", 502)
        view = OrderConfirmationView(self.service, 42, "domaine-du-chene", "wood", "Bois", 2)
        first = interaction()
        await view.confirm.callback(first)
        second = interaction()
        await view.confirm.callback(second)
        self.assertEqual(len(self.api.post_calls), 1)
        second.response.send_message.assert_awaited_once()

    async def test_backend_creation_error_is_shown_without_success_confirmation(self) -> None:
        self.api.post_error = PacteApiError("Quantité invalide", 400)
        view = OrderConfirmationView(self.service, 42, "domaine-du-chene", "wood", "Bois", 2)
        request = interaction()
        await view.confirm.callback(request)
        message = request.followup.send.await_args.args[0]
        self.assertIn("n'a pas confirmé", message)
        self.assertNotIn("Commande créée", message)


if __name__ == "__main__":
    unittest.main()
