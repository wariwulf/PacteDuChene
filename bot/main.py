import logging

import discord
from discord import app_commands
from discord.ext import commands

from api.client import PacteApiClient
from commands.profile import build_profile_command
from commands.economy import register_economy
from commands.sync_members import build_sync_members_command
from config import Settings, load_settings
from services.members import MemberService
from services.economy import EconomyService
from services.member_sync import MemberSyncService
from services.events import DiscordEventService
from services.orders import DiscordOrderService
from services.order_interactions import OrderInteractionService, build_order_command
from services.order_interactions import OrderPanelView
from services.order_panel import OrderPanelService

LOGGER = logging.getLogger(__name__)


def register_order_panel_view(bot: commands.Bot, order_interaction_service: OrderInteractionService) -> None:
    bot.add_view(OrderPanelView(order_interaction_service))


class PacteBot(commands.Bot):
    def __init__(self, settings: Settings) -> None:
        intents = discord.Intents.none()
        intents.guilds = True
        intents.members = True
        intents.message_content = True
        intents.voice_states = True
        super().__init__(
            command_prefix="!",
            intents=intents,
            help_command=None,
        )
        self.settings = settings
        self.api_client = PacteApiClient(settings.pacte_api_url, settings.pacte_bot_api_key)
        self.member_sync_service = MemberSyncService(self.api_client, settings)
        self.economy_service = EconomyService(self.api_client)
        self.event_service = DiscordEventService(self, self.api_client, settings.discord_guild_id, settings.event_poll_seconds, settings.pacte_site_url)
        self.order_service = DiscordOrderService(self, self.api_client, settings.discord_guild_id, settings.pacte_site_url, settings.order_poll_seconds)
        self.order_interaction_service = OrderInteractionService(
            self.api_client,
            MemberService(self.api_client),
            self.order_service,
        )
        self.order_panel_service = OrderPanelService(
            self,
            self.api_client,
            settings.discord_guild_id,
            self.order_interaction_service,
        )

    async def setup_hook(self) -> None:
        LOGGER.info("[ORDER-PANEL-TRACE] setup_hook entry")
        try:
            # Enregistrement avant la connexion Gateway : Discord peut router les
            # custom_id persistants dès le premier événement d'interaction.
            register_order_panel_view(self, self.order_interaction_service)
            LOGGER.info("[ORDER-PANEL-TRACE] vue persistante enregistrée")
            self.tree.add_command(build_profile_command(MemberService(self.api_client)))
            self.tree.add_command(build_order_command(self.order_interaction_service))
            self.tree.add_command(build_sync_members_command(self.member_sync_service))
            await register_economy(self, self.economy_service, self.settings.economy_voice_poll_seconds)
            self.event_service.start()
            self.order_service.start()
            guild = discord.Object(id=self.settings.discord_guild_id)
            self.tree.copy_global_to(guild=guild)
            await self.tree.sync(guild=guild)
        except Exception:
            LOGGER.exception("[ORDER-PANEL-TRACE] setup_hook exception")
            raise
        LOGGER.info("[ORDER-PANEL-TRACE] setup_hook exit success")

    async def on_ready(self) -> None:
        LOGGER.info("[ORDER-PANEL-TRACE] on_ready entry guild_id=%s", self.settings.discord_guild_id)
        await self.order_panel_service.ensure_panel()
        LOGGER.info("[ORDER-PANEL-TRACE] on_ready terminé")

    async def on_interaction(self, interaction: discord.Interaction) -> None:
        data = interaction.data
        custom_id = (
            data.get("custom_id")
            if interaction.type is discord.InteractionType.component and isinstance(data, dict)
            else None
        )
        LOGGER.info(
            "[ORDER-PANEL-TRACE] interaction received interaction_id=%s type=%s custom_id=%s",
            interaction.id,
            interaction.type.name,
            custom_id,
        )

    async def close(self) -> None:
        await self.order_service.stop()
        await self.event_service.stop()
        await self.api_client.close()
        await super().close()

    async def on_member_join(self, member: discord.Member) -> None:
        if member.guild.id == self.settings.discord_guild_id:
            await self.member_sync_service.sync_member(member)

    async def on_member_update(self, _before: discord.Member, after: discord.Member) -> None:
        if after.guild.id == self.settings.discord_guild_id:
            await self.member_sync_service.sync_member(after)

    async def on_member_remove(self, member: discord.Member) -> None:
        if member.guild.id == self.settings.discord_guild_id:
            await self.member_sync_service.sync_removed_member(member.id)


def main() -> None:
    settings = load_settings()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    PacteBot(settings).run(settings.discord_bot_token, log_handler=None)


if __name__ == "__main__":
    main()
