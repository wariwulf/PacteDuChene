from __future__ import annotations

import logging
from urllib.parse import urlencode
from typing import Any

import discord
from discord import app_commands

from api.client import PacteApiClient, PacteApiError
from services.members import MemberService

LOGGER = logging.getLogger(__name__)

FACTIONS: tuple[tuple[str, str], ...] = (
    ("domaine-du-chene", "Domaine du Chêne"),
    ("guilde-des-artisans", "Guilde des Artisans"),
    ("confrerie-de-lepee", "Confrérie de l'Épée"),
)
FACTION_NAMES = dict(FACTIONS)
MAX_QUANTITY = 99_999
MAX_RESULTS = 25


def parse_quantity(raw: str) -> int:
    value = raw.strip()
    if not value.isdecimal():
        raise ValueError("La quantité doit être un nombre entier positif.")
    quantity = int(value)
    if not 1 <= quantity <= MAX_QUANTITY:
        raise ValueError("La quantité doit être comprise entre 1 et 99 999.")
    return quantity


class OrderInteractionService:
    """Orchestre le parcours de commande Discord via l'API Pacte."""

    def __init__(self, api: PacteApiClient, members: MemberService, order_publisher: Any | None = None) -> None:
        self.api = api
        self.members = members
        self.order_publisher = order_publisher

    async def require_active_member(self, discord_id: int) -> None:
        member = await self.members.find_by_discord_id(discord_id)
        if member is None:
            raise ValueError("Aucun compte Pacte n'est lié à ton compte Discord.")
        if member.status != "ACTIVE":
            raise ValueError("Ton compte Pacte n'est pas actif. Contacte un responsable du Pacte.")

    async def search_items(self, faction_id: str, query: str) -> list[dict[str, Any]]:
        path = "/paxdei/items/search?" + urlencode({
            "factionId": faction_id,
            "q": query,
            "limit": MAX_RESULTS,
        })
        payload = await self.api.get(path)
        data = payload.get("data", {})
        items = data.get("items", []) if isinstance(data, dict) else []
        if not isinstance(items, list):
            raise PacteApiError("Réponse de recherche du catalogue invalide.")
        return [item for item in items[:MAX_RESULTS] if isinstance(item, dict)]

    async def create_order(self, discord_id: int, faction_id: str, item_id: str, quantity: int) -> dict[str, Any]:
        # Le backend refait tous les contrôles d'identité et métier au moment de créer.
        return await self.api.post(
            f"/factions/{faction_id}/orders",
            {"discordId": str(discord_id), "itemId": item_id, "quantity": quantity},
        )


def _belongs_to(interaction: discord.Interaction, owner_id: int) -> bool:
    return interaction.user.id == owner_id


async def _reject_other_user(interaction: discord.Interaction) -> bool:
    await interaction.response.send_message(
        "Cette commande appartient à un autre membre.", ephemeral=True
    )
    return False


class FactionSelect(discord.ui.Select):
    def __init__(self, service: OrderInteractionService, owner_id: int) -> None:
        self.service = service
        self.owner_id = owner_id
        options = [discord.SelectOption(label=name, value=faction_id) for faction_id, name in FACTIONS]
        super().__init__(placeholder="Choisir une faction…", options=options)

    async def callback(self, interaction: discord.Interaction) -> None:
        if not _belongs_to(interaction, self.owner_id):
            await _reject_other_user(interaction)
            return
        faction_id = self.values[0]
        await interaction.response.send_modal(OrderSearchModal(self.service, self.owner_id, faction_id))


class ExpiringOrderView(discord.ui.View):
    """Désactive et signale les composants quand le parcours expire."""

    def __init__(self, *, timeout: float) -> None:
        super().__init__(timeout=timeout)
        self.message: Any | None = None

    async def on_timeout(self) -> None:
        for child in self.children:
            if isinstance(child, (discord.ui.Button, discord.ui.Select)):
                child.disabled = True
        if self.message is not None:
            try:
                await self.message.edit(content="Ce parcours de commande a expiré. Lance `/commander` pour recommencer.", view=self)
            except (discord.NotFound, discord.Forbidden, discord.HTTPException):
                LOGGER.debug("Impossible d'actualiser le message d'un parcours de commande expiré")


class FactionView(ExpiringOrderView):
    def __init__(self, service: OrderInteractionService, owner_id: int) -> None:
        super().__init__(timeout=300)
        self.add_item(FactionSelect(service, owner_id))


class OrderPanelView(discord.ui.View):
    """Panneau permanent : les custom_id restent stables entre redémarrages."""

    def __init__(self, service: OrderInteractionService) -> None:
        super().__init__(timeout=None)
        self.service = service

    async def _open(self, interaction: discord.Interaction, faction_id: str) -> None:
        interaction_id = getattr(interaction, "id", "unavailable")
        LOGGER.info(
            "[ORDER-PANEL-TRACE] _open entry interaction_id=%s faction_id=%s",
            interaction_id,
            faction_id,
        )
        try:
            await interaction.response.send_modal(
                OrderSearchModal(self.service, interaction.user.id, faction_id)
            )
        except Exception:
            LOGGER.exception(
                "[ORDER-PANEL-TRACE] send_modal exception interaction_id=%s faction_id=%s",
                interaction_id,
                faction_id,
            )
            raise
        else:
            LOGGER.info(
                "[ORDER-PANEL-TRACE] send_modal success interaction_id=%s faction_id=%s",
                interaction_id,
                faction_id,
            )
        finally:
            LOGGER.info(
                "[ORDER-PANEL-TRACE] _open exit interaction_id=%s faction_id=%s",
                interaction_id,
                faction_id,
            )

    async def on_error(
        self,
        interaction: discord.Interaction,
        error: Exception,
        item: discord.ui.Item[Any],
        /,
    ) -> None:
        custom_id = getattr(item, "custom_id", None)
        LOGGER.error(
            "[ORDER-PANEL-TRACE] persistent view exception interaction_id=%s custom_id=%s",
            getattr(interaction, "id", "unavailable"),
            custom_id,
            exc_info=(type(error), error, error.__traceback__),
        )
        await super().on_error(interaction, error, item)

    @discord.ui.button(label="Domaine du Chêne", style=discord.ButtonStyle.success, emoji="🌳", custom_id="pacte:order-panel:domaine-du-chene")
    async def domaine(self, interaction: discord.Interaction, _button: discord.ui.Button) -> None:
        LOGGER.info(
            "[ORDER-PANEL-TRACE] faction callback entry interaction_id=%s custom_id=%s",
            getattr(interaction, "id", "unavailable"),
            _button.custom_id,
        )
        await self._open(interaction, "domaine-du-chene")

    @discord.ui.button(label="Guilde des Artisans", style=discord.ButtonStyle.primary, emoji="⚒️", custom_id="pacte:order-panel:guilde-des-artisans")
    async def artisans(self, interaction: discord.Interaction, _button: discord.ui.Button) -> None:
        LOGGER.info(
            "[ORDER-PANEL-TRACE] faction callback entry interaction_id=%s custom_id=%s",
            getattr(interaction, "id", "unavailable"),
            _button.custom_id,
        )
        await self._open(interaction, "guilde-des-artisans")

    @discord.ui.button(label="Confrérie de l'Épée", style=discord.ButtonStyle.danger, emoji="⚔️", custom_id="pacte:order-panel:confrerie-de-lepee")
    async def confrerie(self, interaction: discord.Interaction, _button: discord.ui.Button) -> None:
        LOGGER.info(
            "[ORDER-PANEL-TRACE] faction callback entry interaction_id=%s custom_id=%s",
            getattr(interaction, "id", "unavailable"),
            _button.custom_id,
        )
        await self._open(interaction, "confrerie-de-lepee")


class OrderSearchModal(discord.ui.Modal, title="Rechercher un objet"):
    query = discord.ui.TextInput(
        label="Nom de l'objet",
        placeholder="Ex. épée en fer",
        min_length=1,
        max_length=100,
    )

    def __init__(self, service: OrderInteractionService, owner_id: int, faction_id: str) -> None:
        super().__init__(timeout=300)
        self.service = service
        self.owner_id = owner_id
        self.faction_id = faction_id

    async def on_submit(self, interaction: discord.Interaction) -> None:
        if not _belongs_to(interaction, self.owner_id):
            await _reject_other_user(interaction)
            return
        query = str(self.query.value).strip()
        if not query:
            await interaction.response.send_message("Saisis un nom d'objet à rechercher.", ephemeral=True)
            return
        await interaction.response.defer(ephemeral=True, thinking=True)
        try:
            await self.service.require_active_member(interaction.user.id)
            items = await self.service.search_items(self.faction_id, query)
        except ValueError as error:
            await interaction.followup.send(f"❌ {error}", ephemeral=True)
            return
        except PacteApiError as error:
            LOGGER.warning("Recherche des objets de commande impossible: %s", error)
            await interaction.followup.send("Le catalogue est momentanément indisponible. Réessaie.", ephemeral=True)
            return
        except Exception:
            LOGGER.exception("Erreur inattendue pendant la recherche du catalogue")
            await interaction.followup.send("Une erreur empêche la recherche des objets. Réessaie.", ephemeral=True)
            return

        usable_items = [item for item in items if str(item.get("itemId", "")).strip() and len(str(item["itemId"])) <= 100]
        if not usable_items:
            view = OrderSearchAgainView(self.service, self.owner_id, self.faction_id)
            view.message = await interaction.followup.send(
                "Aucun objet trouvé. Tu peux lancer une nouvelle recherche.",
                view=view,
                ephemeral=True,
            )
            return
        view = OrderItemsView(self.service, self.owner_id, self.faction_id, usable_items)
        view.message = await interaction.followup.send(
            f"Résultats pour **{FACTION_NAMES[self.faction_id]}** — sélectionne un objet :",
            view=view,
            ephemeral=True,
        )


class OrderItemsView(ExpiringOrderView):
    def __init__(self, service: OrderInteractionService, owner_id: int, faction_id: str, items: list[dict[str, Any]]) -> None:
        super().__init__(timeout=300)
        self.service = service
        self.owner_id = owner_id
        self.faction_id = faction_id
        self.items = items
        self.add_item(OrderItemSelect(self, items))

    @discord.ui.button(label="Nouvelle recherche", style=discord.ButtonStyle.secondary, row=1)
    async def search_again(self, interaction: discord.Interaction, _button: discord.ui.Button) -> None:
        if not _belongs_to(interaction, self.owner_id):
            await _reject_other_user(interaction)
            return
        await interaction.response.send_modal(OrderSearchModal(self.service, self.owner_id, self.faction_id))


class OrderSearchAgainView(ExpiringOrderView):
    def __init__(self, service: OrderInteractionService, owner_id: int, faction_id: str) -> None:
        super().__init__(timeout=300)
        self.service = service
        self.owner_id = owner_id
        self.faction_id = faction_id

    @discord.ui.button(label="Nouvelle recherche", style=discord.ButtonStyle.secondary)
    async def search_again(self, interaction: discord.Interaction, _button: discord.ui.Button) -> None:
        if not _belongs_to(interaction, self.owner_id):
            await _reject_other_user(interaction)
            return
        await interaction.response.send_modal(OrderSearchModal(self.service, self.owner_id, self.faction_id))


class OrderItemSelect(discord.ui.Select):
    def __init__(self, view: OrderItemsView, items: list[dict[str, Any]]) -> None:
        self.order_view = view
        options = [
            discord.SelectOption(
                label=str(item.get("name") or item["itemId"])[:100],
                value=str(item["itemId"]),
            )
            for item in items[:MAX_RESULTS]
        ]
        super().__init__(placeholder="Choisir un objet…", options=options)

    async def callback(self, interaction: discord.Interaction) -> None:
        if not _belongs_to(interaction, self.order_view.owner_id):
            await _reject_other_user(interaction)
            return
        item = next((entry for entry in self.order_view.items if str(entry.get("itemId")) == self.values[0]), None)
        if item is None:
            await interaction.response.send_message("Cet objet n'est plus disponible. Relance la recherche.", ephemeral=True)
            return
        await interaction.response.send_modal(
            QuantityModal(
                self.order_view.service,
                self.order_view.owner_id,
                self.order_view.faction_id,
                str(item["itemId"]),
                str(item.get("name") or item["itemId"]),
            )
        )


class QuantityModal(discord.ui.Modal, title="Quantité souhaitée"):
    quantity = discord.ui.TextInput(label="Quantité", placeholder="Ex. 10", min_length=1, max_length=5)

    def __init__(self, service: OrderInteractionService, owner_id: int, faction_id: str, item_id: str, item_name: str) -> None:
        super().__init__(timeout=300)
        self.service = service
        self.owner_id = owner_id
        self.faction_id = faction_id
        self.item_id = item_id
        self.item_name = item_name

    async def on_submit(self, interaction: discord.Interaction) -> None:
        if not _belongs_to(interaction, self.owner_id):
            await _reject_other_user(interaction)
            return
        try:
            quantity = parse_quantity(str(self.quantity.value))
        except ValueError as error:
            await interaction.response.send_message(str(error), ephemeral=True)
            return
        view = OrderConfirmationView(self.service, self.owner_id, self.faction_id, self.item_id, self.item_name, quantity)
        quantity_label = f"{quantity:,}".replace(",", " ")
        await interaction.response.send_message(
            "Confirme ta commande :\n"
            f"**Faction :** {FACTION_NAMES[self.faction_id]}\n"
            f"**Objet :** {self.item_name}\n**Quantité :** {quantity_label}",
            view=view,
            ephemeral=True,
        )
        view.message = await interaction.original_response()


class OrderConfirmationView(ExpiringOrderView):
    def __init__(self, service: OrderInteractionService, owner_id: int, faction_id: str, item_id: str, item_name: str, quantity: int) -> None:
        super().__init__(timeout=180)
        self.service = service
        self.owner_id = owner_id
        self.faction_id = faction_id
        self.item_id = item_id
        self.item_name = item_name
        self.quantity = quantity
        self._submitted = False

    @discord.ui.button(label="Confirmer la commande", style=discord.ButtonStyle.success)
    async def confirm(self, interaction: discord.Interaction, _button: discord.ui.Button) -> None:
        if not _belongs_to(interaction, self.owner_id):
            await _reject_other_user(interaction)
            return
        if self._submitted:
            await interaction.response.send_message("Cette commande a déjà été envoyée.", ephemeral=True)
            return
        self._submitted = True
        self.confirm.disabled = True
        await interaction.response.defer(ephemeral=True, thinking=True)
        try:
            payload = await self.service.create_order(
                interaction.user.id, self.faction_id, self.item_id, self.quantity
            )
        except PacteApiError as error:
            LOGGER.warning("Création de commande Discord refusée/échouée: %s", error)
            await interaction.followup.send(
                f"❌ Le backend n'a pas confirmé la création : {error}\n"
                "Pour éviter un doublon, cette confirmation ne peut pas être renvoyée. Vérifie tes commandes sur le site avant de recommencer.",
                ephemeral=True,
            )
            return
        except Exception:
            LOGGER.exception("Erreur inattendue pendant la création d'une commande Discord")
            await interaction.followup.send(
                "❌ Le résultat de la demande est incertain. Pour éviter un doublon, vérifie tes commandes sur le site avant de recommencer.",
                ephemeral=True,
            )
            return

        data = payload.get("data", {})
        order = data.get("order", {}) if isinstance(data, dict) else {}
        if not isinstance(order, dict) or not order.get("orderId"):
            LOGGER.error("Réponse de création de commande invalide: référence absente")
            await interaction.followup.send("Le backend a répondu sans référence exploitable. Contacte un responsable.", ephemeral=True)
            return
        sequence = order.get("sequenceNumber")
        quantity_label = f"{self.quantity:,}".replace(",", " ")
        publication: dict[str, Any] | None = None
        if self.service.order_publisher is not None:
            try:
                publication = await self.service.order_publisher.publish_created_order(order, interaction.user)
            except Exception:
                # La commande existe déjà côté backend : une panne Discord ne
                # doit jamais masquer cette réussite ni déclencher une nouvelle création.
                LOGGER.exception("Commande %s créée mais publication Discord impossible", order.get("orderId"))
                publication = {"ok": False}
        publication_message = ""
        if publication is not None:
            if publication.get("ok"):
                publication_message = f"\n**Fil Discord :** {publication.get('threadUrl', 'créé')}"
            elif publication.get("reason") == "link_outcome_uncertain":
                publication_message = (
                    "\n⚠️ La commande est enregistrée, mais le bot n'a pas pu confirmer la liaison du fil. "
                    "Vérifie la commande sur le site et le salon de faction avant toute nouvelle demande."
                )
            else:
                publication_message = (
                    "\n⚠️ La commande est enregistrée, mais son fil Discord n'a pas encore pu être lié. "
                    "Le bot reprendra sa publication automatiquement ; ne recrée pas la commande."
                )
        await interaction.followup.send(
            "✅ **Commande créée**\n"
            f"**Faction :** {FACTION_NAMES[self.faction_id]}\n"
            f"**Objet :** {self.item_name}\n**Quantité :** {quantity_label}\n"
            f"**Référence :** {order['orderId']}\n"
            f"**Numéro de faction :** {sequence if sequence is not None else '—'}"
            f"{publication_message}",
            ephemeral=True,
        )
        if interaction.message is not None:
            for child in self.children:
                if isinstance(child, discord.ui.Button):
                    child.disabled = True
            try:
                await interaction.message.edit(view=self)
            except (discord.NotFound, discord.Forbidden, discord.HTTPException):
                LOGGER.debug("Impossible de désactiver les boutons après validation de commande")
        self.stop()

    @discord.ui.button(label="Annuler", style=discord.ButtonStyle.secondary)
    async def cancel(self, interaction: discord.Interaction, _button: discord.ui.Button) -> None:
        if not _belongs_to(interaction, self.owner_id):
            await _reject_other_user(interaction)
            return
        self.stop()
        await interaction.response.edit_message(content="Commande annulée.", view=None)


def build_order_command(service: OrderInteractionService) -> app_commands.Command:
    @app_commands.command(name="commander", description="Créer une commande Pacte depuis Discord.")
    async def commander(interaction: discord.Interaction) -> None:
        await interaction.response.defer(ephemeral=True, thinking=True)
        try:
            await service.require_active_member(interaction.user.id)
        except ValueError as error:
            await interaction.followup.send(f"❌ {error}", ephemeral=True)
            return
        except PacteApiError:
            LOGGER.exception("Vérification du compte Discord impossible avant commande")
            await interaction.followup.send("Le service Pacte est momentanément indisponible. Réessaie plus tard.", ephemeral=True)
            return
        except Exception:
            LOGGER.exception("Erreur inattendue pendant la vérification du membre")
            await interaction.followup.send("Impossible de vérifier ton compte Pacte. Réessaie plus tard.", ephemeral=True)
            return
        view = FactionView(service, interaction.user.id)
        view.message = await interaction.followup.send(
            "Choisis la faction pour laquelle tu souhaites passer commande :",
            view=view,
            ephemeral=True,
        )

    return commander
