from __future__ import annotations

import asyncio
import logging
from collections import OrderedDict
from typing import Any

import discord

from api.client import PacteApiClient, PacteApiError

LOGGER = logging.getLogger(__name__)

STATUS_LABELS = {
    "PENDING": "🟡 En attente",
    "ACCEPTED": "🟠 Acceptée",
    "IN_PROGRESS": "🔨 En cours",
    "READY": "📦 Prête",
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
        self._known_channels_by_order: OrderedDict[str, discord.abc.GuildChannel] = OrderedDict()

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
            channel_id = str(order.get("discordThreadId") or "")
            message_id = str(order.get("discordMessageId") or "")
            status = str(order.get("status") or "")

            if not channel_id.isdigit():
                continue

            channel = guild.get_channel(int(channel_id))

            # Les threads peuvent ne plus être présents dans le cache après un
            # redémarrage du bot ou après archivage. On tente donc une récupération.
            if not isinstance(channel, (discord.Thread, discord.TextChannel)):
                try:
                    fetched = await self.bot.fetch_channel(int(channel_id))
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
                        "Salon Discord introuvable ou inaccessible pour la commande %s (channel=%s)",
                        order_id,
                        channel_id,
                    )
                    continue

                if not isinstance(fetched, (discord.Thread, discord.TextChannel)):
                    LOGGER.warning(
                        "Le canal Discord %s n'est ni un thread ni un salon textuel pour la commande %s",
                        channel_id,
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
                    can_delete = (
                        permissions.manage_threads
                        if isinstance(channel, discord.Thread)
                        else permissions.manage_channels
                    )
                    if not can_delete:
                        LOGGER.error(
                            "Impossible de supprimer le salon Discord %s pour %s : permission de gestion manquante.",
                            channel_id,
                            order_id,
                        )
                        continue

                try:
                    await channel.delete(
                        reason="Commande terminée — suppression automatique du ticket"
                    )
                    LOGGER.info(
                        "Salon Discord %s supprimé pour la commande %s",
                        channel_id,
                        order_id,
                    )
                except discord.NotFound:
                    LOGGER.info(
                        "Salon Discord %s déjà supprimé pour la commande %s",
                        channel_id,
                        order_id,
                    )
                except discord.Forbidden:
                    LOGGER.error(
                        "Impossible de supprimer le salon Discord %s pour la commande %s : 403 Missing Permissions.",
                        channel_id,
                        order_id,
                    )
                    continue
                except discord.HTTPException:
                    LOGGER.exception(
                        "Erreur Discord pendant la suppression du salon %s pour la commande %s",
                        channel_id,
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
                assigned_to = str(order.get("assignedToName") or "").strip()
                for field in list(current.fields):
                    if field.name == "Artisan responsable":
                        if assigned_to:
                            current.set_field_at(
                                current.fields.index(field),
                                name="Artisan responsable",
                                value=assigned_to,
                                inline=True,
                            )
                        else:
                            current.remove_field(current.fields.index(field))
                        break
                else:
                    if assigned_to:
                        current.add_field(name="Artisan responsable", value=assigned_to, inline=True)
                await message.edit(embed=current, view=OrderManagementView(self, order))
                LOGGER.info(
                    "Commande %s synchronisée sur Discord : %s",
                    order_id,
                    STATUS_LABELS.get(status, status or "—"),
                )
            except (discord.NotFound, discord.Forbidden, discord.HTTPException):
                LOGGER.warning("Impossible de synchroniser le salon Discord %s", channel_id)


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
        category = channel.category
        if category is None:
            LOGGER.error("Le salon de commandes %s n'appartient à aucune catégorie", channel_id)
            return {"ok": False, "reason": "category_unavailable"}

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
        category_permissions = category.permissions_for(member)
        required_permissions = {
            "view_channel": permissions.view_channel,
            "read_message_history": permissions.read_message_history,
            "embed_links": permissions.embed_links,
            "send_messages": permissions.send_messages,
            "category_view_channel": category_permissions.view_channel,
            "manage_channels": category_permissions.manage_channels,
        }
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
            order_id = str(order.get("orderId"))
            sequence = order.get("sequenceNumber")
            if isinstance(sequence, int) and not isinstance(sequence, bool) and sequence > 0:
                channel_name = f"commande-{sequence:03d}"
            else:
                channel_name = f"commande-{self.safe_name(order, requester)}"
            channel_name = channel_name[:100]
            marker = f"Pacte order: {order_id}"
            order_channel = self._known_channels_by_order.get(order_id)
            if order_channel is not None and (
                getattr(order_channel, "category_id", None) != category.id
                and not (isinstance(order_channel, discord.Thread) and order_channel.parent_id == channel.id)
            ):
                order_channel = None

            # Keep recovery compatibility for orders whose old thread was
            # created before its backend link was saved.
            if order_channel is None:
                order_channel = await self._find_existing_thread(channel, title, visibility)
            if order_channel is None:
                order_channel = await self._find_existing_order_channel(guild, category.id, marker)
            if order_channel is None:
                create_kwargs: dict[str, Any] = {
                    "name": channel_name,
                    "category": category,
                    "topic": marker,
                    "reason": f"Commande Pacte {order_id}",
                }
                if visibility == "PRIVATE":
                    create_kwargs["overwrites"] = self._private_channel_overwrites(guild, requester_id, faction)
                order_channel = await guild.create_text_channel(**create_kwargs)
            if isinstance(order_channel, discord.Thread):
                thread_permissions = channel.permissions_for(member)
                if not thread_permissions.send_messages_in_threads:
                    LOGGER.error("send_messages_in_threads est requis pour reprendre l'ancien fil de %s", order_id)
                    return {"ok": False, "reason": "send_messages_in_threads_required"}
                if order_channel.archived:
                    existing_message = await self._find_order_message(order_channel, order_id)
                    if existing_message is None:
                        if not permissions.manage_threads:
                            LOGGER.error("Manage Threads est requis pour reprendre l'ancien fil de %s", order_id)
                            return {"ok": False, "reason": "manage_threads_required"}
                        await order_channel.edit(archived=False, reason="Reprise de publication d'une commande Pacte")
            elif isinstance(order_channel, discord.TextChannel) and order_channel.name != channel_name:
                await order_channel.edit(name=channel_name, reason=f"Réparation du salon de commande {order_id}")
            self._remember_channel(order_id, order_channel)

            embed = self.build_embed(order, faction, requester)
            message = await self._find_order_message(order_channel, order_id)
            if message is None:
                message = await order_channel.send(embed=embed, view=OrderManagementView(self, order))
            else:
                await message.edit(embed=embed, view=OrderManagementView(self, order))
            link_payload = {
                # The backend validates this logical parent against orderChannelId.
                # The actual new text channel is placed under the same category.
                "parentChannelId": str(channel.id),
                "threadId": str(order_channel.id),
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
            LOGGER.info("Commande %s publiée dans le salon Discord %s", order_id, order_channel.id)
            # Keep the existing publisher result keys for the confirmation view.
            return {"ok": True, "threadId": str(order_channel.id), "threadUrl": order_channel.jump_url}
        except discord.NotFound:
            self._known_channels_by_order.pop(str(order.get("orderId")), None)
            LOGGER.warning("Salon Discord disparu pendant la publication de la commande %s", order.get("orderId"))
            return {"ok": False, "reason": "channel_not_found"}
        except discord.Forbidden:
            LOGGER.exception("Permissions Discord insuffisantes pour la commande %s", order.get("orderId"))
            return {"ok": False, "reason": "discord_forbidden"}
        except discord.HTTPException:
            LOGGER.exception("Erreur Discord pendant la publication de la commande %s", order.get("orderId"))
            return {"ok": False, "reason": "discord_http_error"}
        except Exception:
            LOGGER.exception("Impossible de publier le salon Discord pour %s", order.get("orderId"))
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

    async def _find_existing_order_channel(
        self,
        guild: discord.Guild,
        category_id: int,
        marker: str,
    ) -> discord.TextChannel | None:
        channels = list(guild.channels)
        for candidate in channels:
            if (
                isinstance(candidate, discord.TextChannel)
                and candidate.category_id == category_id
                and candidate.topic == marker
            ):
                return candidate

        # Guild.fetch_channels() converts every returned channel before handing
        # the list back. One channel type newer than this discord.py version
        # therefore breaks the whole lookup. Read raw metadata and fetch only
        # matching text channels so unknown types are ignored safely.
        http = getattr(getattr(guild, "_state", None), "http", None)
        get_raw_channels = getattr(http, "get_all_guild_channels", None)
        if not callable(get_raw_channels):
            raise RuntimeError("La recherche brute des salons Discord est indisponible; reprise suspendue pour éviter un doublon.")
        try:
            raw_channels = await get_raw_channels(guild.id)
        except Exception as error:
            raise RuntimeError(
                "Impossible de vérifier les salons existants; reprise suspendue pour éviter un doublon."
            ) from error

        matches = [
            raw for raw in raw_channels
            if isinstance(raw, dict)
            and str(raw.get("type")) == "0"
            and str(raw.get("parent_id") or "") == str(category_id)
            and str(raw.get("topic") or "") == marker
            and str(raw.get("id") or "").isdigit()
        ]
        for raw in matches:
            channel_id = int(raw["id"])
            cached = guild.get_channel(channel_id)
            if isinstance(cached, discord.TextChannel):
                return cached
            try:
                fetched = await self.bot.fetch_channel(channel_id)
            except discord.NotFound:
                continue
            if isinstance(fetched, discord.TextChannel):
                return fetched
        return None

    async def _find_order_message(
        self,
        channel: discord.TextChannel | discord.Thread,
        order_id: str,
    ) -> discord.Message | None:
        async for message in channel.history(limit=100, oldest_first=True):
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

    def _remember_channel(self, order_id: str, channel: discord.abc.GuildChannel) -> None:
        self._known_channels_by_order[order_id] = channel
        self._known_channels_by_order.move_to_end(order_id)
        while len(self._known_channels_by_order) > 256:
            self._known_channels_by_order.popitem(last=False)

    def _private_channel_overwrites(
        self,
        guild: discord.Guild,
        requester_id: str,
        faction: dict[str, Any],
    ) -> dict[Any, discord.PermissionOverwrite]:
        allow = discord.PermissionOverwrite(view_channel=True, send_messages=True, read_message_history=True)
        overwrites: dict[Any, discord.PermissionOverwrite] = {
            guild.default_role: discord.PermissionOverwrite(view_channel=False),
        }
        if guild.me is not None:
            overwrites[guild.me] = allow
        if requester_id.isdigit():
            overwrites[discord.Object(id=int(requester_id))] = allow
        role_ids = [str(faction.get("leaderRoleId") or "")]
        member_role_ids = faction.get("memberRoleIds", [])
        if isinstance(member_role_ids, list):
            role_ids.extend(str(role_id) for role_id in member_role_ids if role_id)
        for role_id in role_ids:
            role = guild.get_role(int(role_id)) if role_id.isdigit() else None
            if role is not None:
                overwrites[role] = allow
        return overwrites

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
        assigned_to = str(order.get("assignedToName") or "").strip()
        if assigned_to:
            embed.add_field(name="Artisan responsable", value=assigned_to, inline=True)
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

    async def handle_order_action(self, interaction: discord.Interaction, action: str) -> None:
        await interaction.response.defer(ephemeral=True, thinking=True)
        channel_id = str(interaction.channel_id or "")
        try:
            payload = await self.api.post(
                "/factions/internal/bot/orders/actions",
                {"discordId": str(interaction.user.id), "channelId": channel_id, "action": action},
            )
            data = payload.get("data", {})
            order = data.get("order") if isinstance(data, dict) else None
            if not isinstance(order, dict) or not order.get("orderId"):
                raise PacteApiError("Le backend a renvoyé une réponse de commande invalide.")
        except PacteApiError as error:
            await interaction.followup.send(f"❌ {error}", ephemeral=True)
            return
        except Exception:
            LOGGER.exception("Action Discord impossible pour la commande du salon %s", channel_id)
            await interaction.followup.send("❌ Impossible de mettre à jour cette commande. Réessaie après actualisation du salon.", ephemeral=True)
            return

        message = interaction.message
        if message is not None:
            current = message.embeds[0].copy() if message.embeds else self.build_embed(order, order.get("faction", {}), {})
            status = str(order.get("status") or "—")
            for field in list(current.fields):
                if field.name == "Statut":
                    current.set_field_at(
                        current.fields.index(field),
                        name="Statut",
                        value=STATUS_LABELS.get(status, status),
                        inline=field.inline,
                    )
                elif field.name == "Artisan responsable":
                    assigned_to = str(order.get("assignedToName") or "").strip()
                    if assigned_to:
                        current.set_field_at(current.fields.index(field), name=field.name, value=assigned_to, inline=field.inline)
                    else:
                        current.remove_field(current.fields.index(field))
            else:
                if not any(field.name == "Artisan responsable" for field in current.fields):
                    assigned_to = str(order.get("assignedToName") or "").strip()
                    if assigned_to:
                        current.add_field(name="Artisan responsable", value=assigned_to, inline=True)
            try:
                await message.edit(embed=current, view=OrderManagementView(self, order))
            except (discord.NotFound, discord.Forbidden, discord.HTTPException):
                LOGGER.warning("Backend mis à jour mais impossible de rafraîchir le message Discord de %s", order.get("orderId"))
        confirmation = {
            "CLAIM": "Tu es maintenant responsable de cette commande.",
            "ACCEPT": "Commande acceptée.",
            "START": "Fabrication démarrée.",
            "READY": "Commande marquée prête.",
            "COMPLETE": "Commande terminée. Le salon sera clôturé après confirmation backend.",
        }.get(action, "Commande mise à jour.")
        await interaction.followup.send(confirmation, ephemeral=True)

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


ORDER_ACTIONS: dict[str, tuple[str, discord.ButtonStyle]] = {
    "CLAIM": ("Prendre en charge", discord.ButtonStyle.primary),
    "ACCEPT": ("Accepter", discord.ButtonStyle.success),
    "START": ("Démarrer la fabrication", discord.ButtonStyle.primary),
    "READY": ("Marquer prête", discord.ButtonStyle.success),
    "COMPLETE": ("Terminer la commande", discord.ButtonStyle.danger),
}


class OrderManagementButton(discord.ui.Button["OrderManagementView"]):
    def __init__(self, action: str) -> None:
        label, style = ORDER_ACTIONS[action]
        super().__init__(
            label=label,
            style=style,
            custom_id=f"pacte:order-action:{action.lower()}",
        )
        self.action = action

    async def callback(self, interaction: discord.Interaction) -> None:
        if self.view is not None:
            await self.view.service.handle_order_action(interaction, self.action)


class OrderManagementView(discord.ui.View):
    """Persistent action IDs; message-specific instances only show the next action."""

    def __init__(self, service: DiscordOrderService, order: dict[str, Any] | None = None) -> None:
        super().__init__(timeout=None)
        self.service = service
        if order is None:
            actions = list(ORDER_ACTIONS)
        else:
            status = str(order.get("status") or "")
            if status == "PENDING":
                actions = ["ACCEPT"] if order.get("assignedToId") else ["CLAIM"]
            elif status == "ACCEPTED":
                actions = ["START"]
            elif status == "IN_PROGRESS":
                actions = ["READY"]
            elif status == "READY":
                actions = ["COMPLETE"]
            else:
                actions = []
        for action in actions:
            self.add_item(OrderManagementButton(action))
