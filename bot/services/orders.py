from __future__ import annotations

import asyncio
import logging
from collections import OrderedDict
from typing import Any

import discord

from api.client import PacteApiClient

LOGGER = logging.getLogger(__name__)

STATUS_LABELS = {
    "PENDING": "🟡 En attente",
    "IN_PROGRESS": "🔨 En cours",
    "COMPLETED": "✅ Terminée",
    "DELIVERED": "📦 Livrée",
    "REFUSED": "❌ Refusée",
    "CANCELLED": "⚫ Annulée",
}


class DiscordOrderService:
    def __init__(self, bot: discord.Client, api: PacteApiClient, guild_id: int, site_url: str, poll_seconds: int = 5) -> None:
        self.bot = bot
        self.api = api
        self.guild_id = guild_id
        self.site_url = site_url.rstrip("/")
        self.poll_seconds = max(5, poll_seconds)
        self._task: asyncio.Task[None] | None = None
        self._publication_locks: dict[str, asyncio.Lock] = {}
        self._known_threads_by_order: OrderedDict[str, discord.Thread] = OrderedDict()

    def start(self) -> None:
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._loop(), name="pacte-order-scheduler")

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None

    async def _loop(self) -> None:
        await self.poll_once()
        while True:
            try:
                await asyncio.sleep(self.poll_seconds)
                await self.poll_once()
            except asyncio.CancelledError:
                raise
            except Exception:
                LOGGER.exception("Erreur du planificateur des commandes Discord")

    async def poll_once(self) -> None:
        payload = await self.api.get("/factions/internal/bot/pending-orders")
        data = payload.get("data", {})
        orders = data.get("orders", []) if isinstance(data, dict) else []
        factions_payload = await self.api.get("/factions/internal/bot/factions")
        faction_data = factions_payload.get("data", {})
        factions = faction_data.get("factions", []) if isinstance(faction_data, dict) else []
        by_id = {str(f.get("factionId")): f for f in factions if isinstance(f, dict)}
        for order in orders:
            if isinstance(order, dict):
                await self.create_ticket(order, by_id.get(str(order.get("factionId"))))
        await self.sync_active_statuses()


    async def sync_active_statuses(self) -> None:
        payload = await self.api.get("/factions/internal/bot/active-orders")
        data = payload.get("data", {})
        orders = data.get("orders", []) if isinstance(data, dict) else []
        guild = self.bot.get_guild(self.guild_id)
        if guild is None:
            return

        for order in orders:
            if not isinstance(order, dict):
                continue

            order_id = str(order.get("orderId") or "")
            thread_id = str(order.get("discordThreadId") or "")
            message_id = str(order.get("discordMessageId") or "")
            status = str(order.get("status") or "")

            if not thread_id.isdigit():
                continue

            channel = guild.get_channel(int(thread_id))

            # Les threads peuvent ne plus être présents dans le cache après un
            # redémarrage du bot ou après archivage. On tente donc une récupération.
            if not isinstance(channel, discord.Thread):
                try:
                    fetched = await self.bot.fetch_channel(int(thread_id))
                except discord.NotFound:
                    # Le ticket a déjà été supprimé manuellement : on peut
                    # considérer le nettoyage Discord comme terminé et archiver
                    # la commande côté API.
                    if status == "COMPLETED":
                        try:
                            await self.api.post(
                                f"/factions/internal/bot/orders/{order_id}/archive",
                                {},
                            )
                            LOGGER.info("Commande %s archivée côté API après suppression Discord", order_id)
                        except Exception:
                            LOGGER.exception("Impossible d'archiver la commande %s côté API", order_id)
                    continue
                except (discord.Forbidden, discord.HTTPException):
                    LOGGER.warning(
                        "Thread Discord introuvable ou inaccessible pour la commande %s (thread=%s)",
                        order_id,
                        thread_id,
                    )
                    continue

                if not isinstance(fetched, discord.Thread):
                    LOGGER.warning(
                        "Le canal Discord %s n'est pas un thread pour la commande %s",
                        thread_id,
                        order_id,
                    )
                    continue
                channel = fetched

            # Une commande terminée doit disparaître de Discord.
            # COMPLETED est le statut final actuel du backend. DELIVERED est
            # conservé ici uniquement pour compatibilité avec d'anciennes données.
            if status in {"COMPLETED", "DELIVERED"}:
                me = guild.me
                if me is not None:
                    permissions = channel.permissions_for(me)
                    if not permissions.manage_threads:
                        LOGGER.error(
                            "Impossible de supprimer le ticket %s pour %s : le bot n'a pas la permission Manage Threads.",
                            thread_id,
                            order_id,
                        )
                        continue

                try:
                    await channel.delete(
                        reason="Commande terminée — suppression automatique du ticket"
                    )
                    LOGGER.info(
                        "Ticket Discord %s supprimé pour la commande %s",
                        thread_id,
                        order_id,
                    )
                except discord.NotFound:
                    LOGGER.info(
                        "Ticket Discord %s déjà supprimé pour la commande %s",
                        thread_id,
                        order_id,
                    )
                except discord.Forbidden:
                    LOGGER.error(
                        "Impossible de supprimer le ticket Discord %s pour la commande %s : 403 Missing Permissions. Vérifier Manage Threads sur le salon parent.",
                        thread_id,
                        order_id,
                    )
                    continue
                except discord.HTTPException:
                    LOGGER.exception(
                        "Erreur Discord pendant la suppression du ticket %s pour la commande %s",
                        thread_id,
                        order_id,
                    )
                    continue

                # Important : l'archivage côté API ne doit avoir lieu qu'après
                # une suppression Discord réussie (ou si le ticket n'existe déjà plus).
                try:
                    await self.api.post(
                        f"/factions/internal/bot/orders/{order_id}/archive",
                        {},
                    )
                    LOGGER.info("Commande %s archivée côté API", order_id)
                except Exception:
                    LOGGER.exception("Ticket supprimé mais impossible d'archiver la commande %s côté API", order_id)
                continue

            if not message_id.isdigit():
                continue

            try:
                message = await channel.fetch_message(int(message_id))
                current = message.embeds[0].copy() if message.embeds else discord.Embed(title="Commande Pacte")
                for field in current.fields:
                    if field.name == "Statut":
                        current.set_field_at(
                            current.fields.index(field),
                            name="Statut",
                            value=STATUS_LABELS.get(status, status or "—"),
                            inline=field.inline,
                        )
                        break
                else:
                    current.add_field(
                        name="Statut",
                        value=STATUS_LABELS.get(status, status or "—"),
                        inline=True,
                    )
                await message.edit(embed=current)
                LOGGER.info(
                    "Commande %s synchronisée sur Discord : %s",
                    order_id,
                    STATUS_LABELS.get(status, status or "—"),
                )
            except (discord.NotFound, discord.Forbidden, discord.HTTPException):
                LOGGER.warning("Impossible de synchroniser le ticket Discord %s", thread_id)


    async def create_ticket(self, order: dict[str, Any], faction: dict[str, Any] | None) -> None:
        result = await self._publish_order(order, faction)
        if not result.get("ok"):
            LOGGER.warning(
                "Publication Discord en attente pour la commande %s : %s",
                order.get("orderId"),
                result.get("reason", "erreur inconnue"),
            )

    async def publish_created_order(self, order: dict[str, Any], requester_user: discord.abc.User) -> dict[str, Any]:
        """Publie une commande créée par interaction, puis laisse le poll reprendre en cas d'échec."""
        normalized = dict(order)
        normalized["requester"] = {
            "discordId": str(requester_user.id),
            "discordUsername": str(requester_user.name),
            "username": str(requester_user.name),
            "displayName": str(getattr(requester_user, "display_name", requester_user.name)),
        }
        item = normalized.get("item")
        if not normalized.get("items") and isinstance(item, dict):
            normalized["items"] = [item]

        try:
            payload = await self.api.get("/factions/internal/bot/factions")
            data = payload.get("data", {})
            factions = data.get("factions", []) if isinstance(data, dict) else []
            faction_id = str((normalized.get("faction") or {}).get("factionId") or "")
            faction = next(
                (entry for entry in factions if isinstance(entry, dict) and str(entry.get("factionId")) == faction_id),
                None,
            ) if isinstance(factions, list) else None
            if faction is None:
                LOGGER.error("Configuration de faction introuvable pour la commande %s", normalized.get("orderId"))
                return {"ok": False, "reason": "faction_configuration_missing"}
            return await self._publish_order(normalized, faction)
        except Exception:
            LOGGER.exception("Impossible de préparer la publication Discord de la commande %s", normalized.get("orderId"))
            return {"ok": False, "reason": "faction_lookup_failed"}

    async def _publish_order(self, order: dict[str, Any], faction: dict[str, Any] | None) -> dict[str, Any]:
        order_id = str(order.get("orderId") or "").strip()
        if not order_id:
            return {"ok": False, "reason": "order_reference_missing"}
        lock = self._publication_locks.setdefault(order_id, asyncio.Lock())
        async with lock:
            return await self._publish_order_locked(order, faction)

    async def _publish_order_locked(self, order: dict[str, Any], faction: dict[str, Any] | None) -> dict[str, Any]:
        if not faction:
            LOGGER.warning("Faction inconnue pour la commande %s", order.get("orderId"))
            return {"ok": False, "reason": "faction_missing"}
        guild = self.bot.get_guild(self.guild_id)
        if guild is None:
            LOGGER.warning("Guild Discord %s introuvable", self.guild_id)
            return {"ok": False, "reason": "guild_missing"}
        channel_id = str(faction.get("orderChannelId") or "")
        if not channel_id.isdigit():
            LOGGER.error("Identifiant de salon de commandes invalide pour la faction %s", faction.get("factionId"))
            return {"ok": False, "reason": "channel_id_invalid"}
        channel = guild.get_channel(int(channel_id))
        if channel is None:
            try:
                channel = await guild.fetch_channel(int(channel_id))
            except (discord.NotFound, discord.Forbidden, discord.HTTPException):
                LOGGER.exception("Salon de commandes %s introuvable ou inaccessible", channel_id)
                return {"ok": False, "reason": "channel_unavailable"}
        if not isinstance(channel, discord.TextChannel):
            LOGGER.warning("Salon de commandes introuvable: %s", channel_id)
            return {"ok": False, "reason": "channel_unavailable"}

        requester = order.get("requester") or {}
        requester_id = str(requester.get("discordId") or "")
        visibility = str(order.get("visibility") or "PUBLIC")
        sequence = order.get("sequenceNumber")
        faction_name = str(faction.get("name") or "Faction")
        if isinstance(sequence, int) and not isinstance(sequence, bool) and sequence > 0:
            title = f"{faction_name} #{sequence:03d}"
        else:
            # Compatibilité avec les commandes historiques sans numéro séquentiel.
            title = f"{order.get('orderId', 'CMD')} — {self.safe_name(order, requester)}"
        title = title[:100]

        member = guild.me
        if member is None:
            LOGGER.error("Le bot n'est pas résolu comme membre du serveur %s", self.guild_id)
            return {"ok": False, "reason": "bot_member_unavailable"}
        permissions = channel.permissions_for(member)
        required_permissions = {
            "view_channel": permissions.view_channel,
            "read_message_history": permissions.read_message_history,
            "embed_links": permissions.embed_links,
        }
        if visibility == "PRIVATE":
            # La liste des fils privés archivés, nécessaire à la reprise sans
            # doublon, exige Manage Threads côté Discord.
            required_permissions["manage_threads"] = permissions.manage_threads
        missing = [name for name, granted in required_permissions.items() if not granted]
        if missing:
            LOGGER.error(
                "Permissions manquantes sur le salon %s pour la commande %s : %s",
                channel.id,
                order.get("orderId"),
                ", ".join(missing),
            )
            return {"ok": False, "reason": "missing_permissions", "permissions": missing}

        try:
            thread = self._known_threads_by_order.get(str(order.get("orderId")))
            if thread is not None and (thread.name != title or thread.parent_id != channel.id):
                thread = None
            if thread is None:
                thread = await self._find_existing_thread(channel, title, visibility)
            if thread is None:
                create_permission = permissions.create_private_threads if visibility == "PRIVATE" else permissions.create_public_threads
                missing_create_permissions = []
                if not create_permission:
                    missing_create_permissions.append("create_private_threads" if visibility == "PRIVATE" else "create_public_threads")
                if not permissions.send_messages_in_threads:
                    missing_create_permissions.append("send_messages_in_threads")
                if missing_create_permissions:
                    LOGGER.error(
                        "Permissions %s manquantes sur le salon %s pour la commande %s",
                        ", ".join(missing_create_permissions),
                        channel.id,
                        order.get("orderId"),
                    )
                    return {"ok": False, "reason": "missing_create_thread_permission"}
                thread_type = discord.ChannelType.private_thread if visibility == "PRIVATE" else discord.ChannelType.public_thread
                thread = await channel.create_thread(
                    name=title,
                    type=thread_type,
                    auto_archive_duration=10080,
                    reason=f"Commande Pacte {order.get('orderId')}",
                )
                if visibility == "PRIVATE":
                    await self.add_private_members(thread, requester_id, str(faction.get("leaderRoleId") or ""), guild)
            elif thread.archived:
                existing_message = await self._find_order_message(thread, str(order.get("orderId")))
                if existing_message is None:
                    if not permissions.manage_threads:
                        LOGGER.error("Manage Threads est requis pour reprendre le fil archivé de %s", order.get("orderId"))
                        return {"ok": False, "reason": "manage_threads_required"}
                    await thread.edit(archived=False, reason="Reprise de publication d'une commande Pacte")
            self._remember_thread(str(order.get("orderId")), thread)

            embed = self.build_embed(order, faction, requester)
            message = await self._find_order_message(thread, str(order.get("orderId")))
            if message is None:
                if not permissions.send_messages_in_threads:
                    LOGGER.error("send_messages_in_threads est requis pour terminer la publication de %s", order.get("orderId"))
                    return {"ok": False, "reason": "send_messages_in_threads_required"}
                message = await thread.send(embed=embed)
            link_payload = {
                "parentChannelId": str(channel.id),
                "threadId": str(thread.id),
                "messageId": str(message.id),
            }
            try:
                await self.api.post(
                    f"/factions/internal/bot/orders/{order['orderId']}/discord",
                    link_payload,
                )
            except Exception:
                link_state = await self._discord_link_state(str(order["orderId"]), link_payload)
                if link_state == "linked":
                    LOGGER.info("Liaison de la commande %s confirmée après une réponse API incertaine", order.get("orderId"))
                elif link_state == "pending":
                    LOGGER.warning("Liaison de la commande %s en attente d'une reprise par le poll", order.get("orderId"))
                    return {"ok": False, "reason": "link_retry_pending"}
                else:
                    LOGGER.exception("Résultat incertain de la liaison Discord pour la commande %s", order.get("orderId"))
                    return {"ok": False, "reason": "link_outcome_uncertain"}
            LOGGER.info("Commande %s publiée dans le fil Discord %s", order.get("orderId"), thread.id)
            return {"ok": True, "threadId": str(thread.id), "threadUrl": thread.jump_url}
        except discord.NotFound:
            self._known_threads_by_order.pop(str(order.get("orderId")), None)
            LOGGER.warning("Fil Discord disparu pendant la publication de la commande %s", order.get("orderId"))
            return {"ok": False, "reason": "thread_not_found"}
        except discord.Forbidden:
            LOGGER.exception("Permissions Discord insuffisantes pour la commande %s", order.get("orderId"))
            return {"ok": False, "reason": "discord_forbidden"}
        except discord.HTTPException:
            LOGGER.exception("Erreur Discord pendant la publication de la commande %s", order.get("orderId"))
            return {"ok": False, "reason": "discord_http_error"}
        except Exception:
            LOGGER.exception("Impossible de créer le ticket Discord pour %s", order.get("orderId"))
            return {"ok": False, "reason": "publication_failed"}

    async def _find_existing_thread(
        self,
        channel: discord.TextChannel,
        title: str,
        visibility: str,
    ) -> discord.Thread | None:
        for thread in channel.threads:
            if thread.name == title and (visibility != "PRIVATE" or thread.is_private()):
                return thread
        async for thread in channel.archived_threads(
            private=visibility == "PRIVATE",
            joined=visibility == "PRIVATE",
            limit=None,
        ):
            if thread.name == title:
                return thread
        return None

    async def _find_order_message(self, thread: discord.Thread, order_id: str) -> discord.Message | None:
        async for message in thread.history(limit=100, oldest_first=True):
            for embed in message.embeds:
                if any(field.name == "Commande" and field.value == order_id for field in embed.fields):
                    return message
        return None

    async def _discord_link_state(self, order_id: str, link_payload: dict[str, str]) -> str:
        """Réconcilie un timeout API en vérifiant les listes internes déjà disponibles."""
        try:
            active_payload = await self.api.get("/factions/internal/bot/active-orders")
            active_data = active_payload.get("data", {})
            active = active_data.get("orders", []) if isinstance(active_data, dict) else []
            if isinstance(active, list) and any(
                isinstance(order, dict)
                and str(order.get("orderId")) == order_id
                and str(order.get("discordThreadId")) == link_payload["threadId"]
                and str(order.get("discordMessageId")) == link_payload["messageId"]
                and str(order.get("discordParentChannelId")) == link_payload["parentChannelId"]
                for order in active
            ):
                return "linked"

            pending_payload = await self.api.get("/factions/internal/bot/pending-orders")
            pending_data = pending_payload.get("data", {})
            pending = pending_data.get("orders", []) if isinstance(pending_data, dict) else []
            if isinstance(pending, list) and any(
                isinstance(order, dict) and str(order.get("orderId")) == order_id
                for order in pending
            ):
                return "pending"
        except Exception:
            LOGGER.exception("Impossible de vérifier l'état de liaison Discord de la commande %s", order_id)
        return "unknown"

    def _remember_thread(self, order_id: str, thread: discord.Thread) -> None:
        self._known_threads_by_order[order_id] = thread
        self._known_threads_by_order.move_to_end(order_id)
        while len(self._known_threads_by_order) > 256:
            self._known_threads_by_order.popitem(last=False)

    async def add_private_members(self, thread: discord.Thread, requester_id: str, leader_role_id: str, guild: discord.Guild) -> None:
        ids: set[int] = set()
        if requester_id.isdigit():
            ids.add(int(requester_id))
        role = guild.get_role(int(leader_role_id)) if leader_role_id.isdigit() else None
        if role:
            ids.update(member.id for member in role.members)
        for member_id in ids:
            member = guild.get_member(member_id)
            if member:
                try:
                    await thread.add_user(member)
                except discord.HTTPException:
                    LOGGER.warning("Impossible d'ajouter %s au thread privé %s", member.id, thread.id)

    def safe_name(self, order: dict[str, Any], requester: dict[str, Any]) -> str:
        return str(requester.get("displayName") or requester.get("username") or requester.get("discordUsername") or "Membre")

    def build_embed(self, order: dict[str, Any], faction: dict[str, Any], requester: dict[str, Any]) -> discord.Embed:
        url = f"{self.site_url}/espace-membre/commandes/{order.get('orderId', '')}"
        sequence = order.get("sequenceNumber")
        sequence_label = f"#{sequence:03d}" if isinstance(sequence, int) and not isinstance(sequence, bool) and sequence > 0 else "—"
        embed = discord.Embed(
            title=f"{faction.get('icon', '📜')} Commande {faction.get('name', 'Pacte')} {sequence_label}",
            description=f"[🌐 Voir la commande sur le site]({url})",
            color=discord.Color.gold(),
        )
        embed.add_field(name="Commande", value=str(order.get("orderId", "—")), inline=True)
        embed.add_field(name="Faction", value=str(faction.get("name", "—")), inline=True)
        if sequence_label != "—":
            embed.add_field(name="Numéro séquentiel", value=sequence_label, inline=True)
        embed.add_field(name="Demandeur", value=self.safe_name(order, requester), inline=True)
        embed.add_field(name="Statut", value=STATUS_LABELS.get(str(order.get("status")), str(order.get("status", "—"))), inline=True)
        embed.add_field(name="Visibilité", value="🔒 Privée" if order.get("visibility") == "PRIVATE" else "👥 Publique", inline=True)
        items = order.get("items") or []
        lines = [
            f"• **{item.get('quantity', 1)} ×** {str(item.get('name', 'Objet'))[:150]}"
            for item in items if isinstance(item, dict)
        ]
        self.add_multiline_fields(embed, "Demande", lines or ["—"], str(order.get("orderId", "—")))
        if order.get("recipeIngredients"):
            ingredients = [
                f"• {ingredient.get('quantity', 1)} × {str(ingredient.get('name', 'Ingrédient'))[:150]}"
                for ingredient in order["recipeIngredients"] if isinstance(ingredient, dict)
            ]
            self.add_multiline_fields(
                embed,
                "Recette — ingrédients nécessaires",
                ingredients or ["—"],
                str(order.get("orderId", "—")),
            )
        if order.get("message"):
            embed.add_field(name="Précisions", value=str(order["message"])[:1024], inline=False)
        embed.set_footer(text="Le Pacte du Chêne · Commandes")
        return embed

    def add_multiline_fields(self, embed: discord.Embed, field_name: str, lines: list[str], order_id: str) -> None:
        chunks: list[str] = []
        current = ""
        for line in lines:
            line = line[:1024]
            candidate = f"{current}\n{line}" if current else line
            if len(candidate) > 1024:
                chunks.append(current)
                current = line
            else:
                current = candidate
        if current:
            chunks.append(current)

        for index, chunk in enumerate(chunks):
            label = field_name if index == 0 else f"{field_name} (suite {index + 1})"
            if len(embed.fields) >= 25 or len(embed) + len(label) + len(chunk) > 6000:
                LOGGER.warning("Informations du message Discord tronquées par les limites d'embed pour %s", order_id)
                break
            embed.add_field(name=label[:256], value=chunk, inline=False)
