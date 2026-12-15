import assert from "node:assert/strict";
import test from "node:test";
import { UserRole } from "../../common/constants/roles";
import * as discordRepository from "../discord/discord.repository";
import { botService } from "../bot/bot.service";
import { paxDeiFactionCatalogService } from "../paxdei/paxdei.faction-catalog.service";
import { paxDeiItemsService } from "../paxdei/paxdei.items.service";
import { factionsService } from "./factions.service";
import type { BotMemberDto } from "../bot/bot.types";

const discordId = "123456789012345678";
const member = {
  memberId: "member-db-id",
  displayName: "Membre Pacte",
  username: "membre",
  role: UserRole.PLAYER,
  status: "ACTIVE" as const,
  discordId,
};

async function withCreationMocks<T>(run: (state: {
  calls: Array<{ user: unknown; factionId: string; input: unknown }>;
  setMember(value: BotMemberDto | null): void;
  setLinked(linked: boolean): void;
  setFactionEnabled(enabled: boolean): void;
  setItem(value: { itemId: string; name: string } | null): void;
  setAllowed(allowed: boolean): void;
}) => Promise<T>): Promise<T> {
  const originals = {
    findMember: botService.findMemberByDiscordId,
    findLink: (discordRepository as any).findByDiscordId,
    getFaction: factionsService.get,
    getItem: paxDeiItemsService.get,
    isAllowed: paxDeiFactionCatalogService.isAllowed,
    createOrder: factionsService.createOrder,
  };
  const state = {
    calls: [] as Array<{ user: unknown; factionId: string; input: unknown }>,
    currentMember: member as BotMemberDto | null,
    linked: true,
    factionEnabled: true,
    item: { itemId: "iron_sword", name: "Épée en fer" } as { itemId: string; name: string } | null,
    allowed: true,
  };
  const sequenceByFaction = new Map<string, number>();

  (botService as any).findMemberByDiscordId = async () => state.currentMember;
  (discordRepository as any).findByDiscordId = async () => state.linked ? { memberId: "member-db-id" } : null;
  (factionsService as any).get = async (id: string) => ({
    factionId: id,
    name: id === "guilde-des-artisans" ? "Guilde des Artisans" : "Domaine du Chêne",
    enabled: state.factionEnabled,
  });
  (paxDeiItemsService as any).get = async () => {
    if (!state.item) throw new Error("Objet Pax Dei introuvable.");
    return state.item;
  };
  (paxDeiFactionCatalogService as any).isAllowed = async () => state.allowed;
  (factionsService as any).createOrder = async (user: unknown, factionId: string, input: unknown) => {
    state.calls.push({ user, factionId, input });
    const sequenceNumber = (sequenceByFaction.get(factionId) ?? 0) + 1;
    sequenceByFaction.set(factionId, sequenceNumber);
    const payload = input as { items: Array<{ itemId: string; name: string; quantity: number }> };
    return {
      _id: "order-db-id",
      orderId: "CMD-TEST-01",
      sequenceNumber,
      factionId,
      requesterId: "member-db-id",
      status: "PENDING",
      items: payload.items,
    };
  };

  try {
    return await run({
      calls: state.calls,
      setMember(value) { state.currentMember = value; },
      setLinked(value) { state.linked = value; },
      setFactionEnabled(value) { state.factionEnabled = value; },
      setItem(value) { state.item = value; },
      setAllowed(value) { state.allowed = value; },
    });
  } finally {
    botService.findMemberByDiscordId = originals.findMember;
    (discordRepository as any).findByDiscordId = originals.findLink;
    factionsService.get = originals.getFaction;
    paxDeiItemsService.get = originals.getItem;
    paxDeiFactionCatalogService.isAllowed = originals.isAllowed;
    factionsService.createOrder = originals.createOrder;
  }
}

test("Discord creation accepts only an active linked member and delegates to createOrder", async () => {
  await withCreationMocks(async ({ calls }) => {
    const result = await factionsService.createOrderFromDiscord(
      discordId,
      "guilde-des-artisans",
      "iron_sword",
      3,
    );

    assert.equal(result.order.orderId, "CMD-TEST-01");
    assert.equal(result.order.sequenceNumber, 1);
    assert.equal(result.faction.name, "Guilde des Artisans");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      user: { id: "member-db-id", role: "PLAYER" },
      factionId: "guilde-des-artisans",
      input: {
        items: [{ itemId: "iron_sword", name: "Épée en fer", quantity: 3, kind: "PAXDEI_ITEM" }],
      },
    });
  });
});

test("Discord creation distinguishes unlinked, deleted, suspended, and other non-active accounts", async () => {
  await withCreationMocks(async ({ setMember, setLinked }) => {
    setMember(null);
    setLinked(false);
    await assert.rejects(
      factionsService.createOrderFromDiscord(discordId, "domaine-du-chene", "oak", 1),
      (error: unknown) => (error as { code?: string }).code === "ACCOUNT_NOT_LINKED",
    );

    setLinked(true);
    await assert.rejects(
      factionsService.createOrderFromDiscord(discordId, "domaine-du-chene", "oak", 1),
      (error: unknown) => (error as { code?: string }).code === "ACCOUNT_UNAVAILABLE",
    );

    setMember({ ...member, status: "SUSPENDED" });
    await assert.rejects(
      factionsService.createOrderFromDiscord(discordId, "domaine-du-chene", "oak", 1),
      (error: unknown) => (error as { code?: string }).code === "ACCOUNT_SUSPENDED",
    );
  });
});

test("Discord creation rejects invalid factions, inactive factions, invalid items, and invalid quantities", async () => {
  await withCreationMocks(async ({ setFactionEnabled, setItem, setAllowed, calls }) => {
    await assert.rejects(
      factionsService.createOrderFromDiscord(discordId, "unknown", "iron_sword", 1),
      (error: unknown) => (error as { code?: string }).code === "FACTION_NOT_FOUND",
    );

    setFactionEnabled(false);
    await assert.rejects(
      factionsService.createOrderFromDiscord(discordId, "domaine-du-chene", "iron_sword", 1),
      (error: unknown) => (error as { code?: string }).code === "FACTION_DISABLED",
    );
    setFactionEnabled(true);

    setItem(null);
    await assert.rejects(
      factionsService.createOrderFromDiscord(discordId, "domaine-du-chene", "missing", 1),
      (error: unknown) => (error as { code?: string }).code === "ITEM_NOT_FOUND",
    );
    setItem({ itemId: "iron_sword", name: "Épée en fer" });
    setAllowed(false);
    await assert.rejects(
      factionsService.createOrderFromDiscord(discordId, "domaine-du-chene", "iron_sword", 1),
      (error: unknown) => (error as { code?: string }).code === "ITEM_NOT_ALLOWED",
    );

    setAllowed(true);
    for (const quantity of [0, -1, 100000, 1.5, "2"]) {
      await assert.rejects(
        factionsService.createOrderFromDiscord(discordId, "domaine-du-chene", "iron_sword", quantity),
        (error: unknown) => (error as { code?: string }).code === "INVALID_QUANTITY",
      );
    }
    assert.equal(calls.length, 0);
  });
});

test("the Discord adapter preserves independent faction numbering through the shared creation path", async () => {
  await withCreationMocks(async ({ calls }) => {
    const domaine = await factionsService.createOrderFromDiscord(discordId, "domaine-du-chene", "iron_sword", 1);
    const artisans = await factionsService.createOrderFromDiscord(discordId, "guilde-des-artisans", "iron_sword", 1);
    const domaineAgain = await factionsService.createOrderFromDiscord(discordId, "domaine-du-chene", "iron_sword", 1);
    assert.deepEqual([domaine.order.sequenceNumber, artisans.order.sequenceNumber, domaineAgain.order.sequenceNumber], [1, 1, 2]);
    assert.deepEqual(calls.map((call) => call.factionId), ["domaine-du-chene", "guilde-des-artisans", "domaine-du-chene"]);
  });
});
