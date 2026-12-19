from __future__ import annotations

import asyncio
import logging
from uuid import uuid4
from typing import Any

import discord

from api.client import PacteApiClient
from services.order_interactions import FACTIONS, OrderInteractionService, OrderPanelView

LOGGER = logging.getLogger(__name__)
PANEL_MARKER = "pacte-order-panel:v1"


class OrderPanelService:
    """Publie et réconcilie le panneau permanent à partir du canal configuré des factions."""

    def __init__(self, bot: discord.Client, api: PacteApiClient, guild_id: int, orders: OrderInteractionService) -> None:
        self.bot = bot
        self.api = api
        self.guild_id = guild_id
        self.orders = orders
        self.view: OrderPanelView | None = None
        self._lock = asyncio.Lock()

    def register_persistent_view(self) -> OrderPanelView:
        """Create and register the single panel view while the event loop is running."""
        asyncio.get_running_loop()
        if self.view is None:
            view = OrderPanelView(self.orders)
            self.bot.add_view(view)
            self.view = view
        return self.view

    async def ensure_panel(self) -> None:
        # on_ready peut être rappelé après chaque reconnexion.
        async with self._lock:
            try:
                view = self.register_persistent_view()
                await self._ensure_panel(view)
            except Exception:
                LOGGER.exception("Impossible de vérifier le panneau permanent des commandes")

    async def _ensure_panel(self, view: OrderPanelView) -> None:
        factions_payload = await self.api.get("/factions/internal/bot/factions")
        data = factions_payload.get("data", {})
        factions = data.get("factions", []) if isinstance(data, dict) else []
        by_id = {str(f.get("factionId")): f for f in factions if isinstance(f, dict)}
        expected = {faction_id for faction_id, _ in FACTIONS}
        if not expected.issubset(by_id):
            LOGGER.error("Panneau non publié : la configuration backend ne contient pas les trois factions actives")
            return
        channel_ids = {str(by_id[faction_id].get("orderChannelId") or "") for faction_id in expected}
        if len(channel_ids) != 1 or not next(iter(channel_ids)).isdigit():
            LOGGER.error("Panneau non publié : les trois factions doivent partager un orderChannelId valide")
            return
        channel_id = next(iter(channel_ids))

        guild = self.bot.get_guild(self.guild_id)
        if guild is None:
            LOGGER.error("Panneau non publié : serveur Discord %s introuvable", self.guild_id)
            return
        channel = guild.get_channel(int(channel_id))
        if channel is None:
            channel = await guild.fetch_channel(int(channel_id))
        if not isinstance(channel, discord.TextChannel):
            LOGGER.error("Panneau non publié : %s n'est pas un salon textuel", channel_id)
            return
        me = guild.me
        if me is None:
            LOGGER.error("Panneau non publié : membre bot introuvable dans le serveur")
            return
        permissions = channel.permissions_for(me)
        required = {
            "view_channel": permissions.view_channel,
            "read_message_history": permissions.read_message_history,
            "send_messages": permissions.send_messages,
            "embed_links": permissions.embed_links,
            "create_public_threads": permissions.create_public_threads,
            "send_messages_in_threads": permissions.send_messages_in_threads,
        }
        missing = [name for name, granted in required.items() if not granted]
        if missing:
            LOGGER.error("Panneau non publié : permissions manquantes sur %s : %s", channel_id, ", ".join(missing))
            return

        panel_payload = await self.api.get("/factions/internal/bot/order-panel")
        panel_data = panel_payload.get("data", {})
        panel = panel_data.get("panel") if isinstance(panel_data, dict) else None
        if isinstance(panel, dict) and str(panel.get("channelId")) == channel_id:
            message_id = str(panel.get("messageId") or "")
            if message_id.isdigit():
                try:
                    message = await channel.fetch_message(int(message_id))
                    if self._is_panel(message):
                        await message.edit(view=view)
                        LOGGER.info("Panneau des commandes déjà présent dans le salon %s", channel_id)
                        return
                except discord.NotFound:
                    LOGGER.info("Message du panneau supprimé ; une récupération va être tentée")
                except (discord.Forbidden, discord.HTTPException):
                    LOGGER.exception("Impossible de récupérer le message du panneau %s", message_id)
                    return

        lease_token = str(uuid4())
        try:
            claim = await self.api.post(
                "/factions/internal/bot/order-panel/claim",
                {"channelId": channel_id, "leaseToken": lease_token},
            )
        except Exception as error:
            LOGGER.info("Panneau déjà en cours de réconciliation ou backend indisponible : %s", error)
            return

        try:
            # Le marqueur permet de terminer une liaison interrompue après l'envoi,
            # sans créer un second message au redémarrage suivant.
            existing = await self._find_panel_message(channel)
            if existing is None:
                embed = discord.Embed(
                    title="Carnet de Commande",
                    description=(
                        "Choisis une faction pour démarrer ta commande.\n\n"
                        "Le parcours est privé ; ton compte Pacte doit être lié et actif."
                    ),
                    color=discord.Color.dark_green(),
                )
                embed.set_footer(text=PANEL_MARKER)
                existing = await channel.send(embed=embed, view=view, allowed_mentions=discord.AllowedMentions.none())
            await self.api.post(
                "/factions/internal/bot/order-panel/complete",
                {"channelId": channel_id, "messageId": str(existing.id), "leaseToken": lease_token},
            )
            LOGGER.info("Panneau permanent des commandes actif : %s", existing.jump_url)
        except Exception:
            LOGGER.exception("Envoi ou liaison du panneau impossible ; le marqueur permettra la reprise")
            try:
                await self.api.post("/factions/internal/bot/order-panel/release", {"leaseToken": lease_token})
            except Exception:
                LOGGER.debug("Le verrou du panneau expirera automatiquement", exc_info=True)

    @staticmethod
    def _is_panel(message: Any) -> bool:
        return bool(
            getattr(getattr(message, "author", None), "bot", False)
            and any(PANEL_MARKER in (embed.footer.text or "") for embed in getattr(message, "embeds", []))
        )

    async def _find_panel_message(self, channel: discord.TextChannel) -> Any | None:
        # La recherche complète n'est utilisée qu'en cas de pointeur absent ou
        # cassé ; elle évite de republier un panneau ancien après perte du lien API.
        async for message in channel.history(limit=None, oldest_first=False):
            if self._is_panel(message):
                return message
        return None
