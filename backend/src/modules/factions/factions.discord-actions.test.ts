import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import type { AddressInfo } from "node:net";
import { UserRole } from "../../common/constants/roles";
import { botService } from "../bot/bot.service";
import { Order } from "./factions.model";
import { ordersRepository } from "./factions.repository";
import { factionsService } from "./factions.service";
import { factionsBotRoutes } from "./factions.routes";

const discordA = "123456789012345678";
const discordB = "123456789012345679";
const channelId = "223456789012345678";
const faction = {
  factionId: "guilde-des-artisans",
  name: "Guilde des Artisans",
  enabled: true,
  leaderRoleId: "leader-role",
  memberRoleIds: ["artisan-role"],
};

type State = {
  order: Record<string, any>;
  roles: string[];
  member: { memberId: string; displayName: string; role: UserRole; status: "ACTIVE" | "SUSPENDED" };
  transitions: Array<[string, string, string, string | undefined]>;
};

async function withActionMocks<T>(run: (state: State) => Promise<T>): Promise<T> {
  const originals = {
    findMember: botService.findMemberByDiscordId,
    getFaction: factionsService.get,
    findByChannel: ordersRepository.findByDiscordChannelId,
    claim: ordersRepository.claim,
    findById: ordersRepository.findById,
    transition: ordersRepository.transitionStatus,
    fetch: globalThis.fetch,
    guildId: process.env.DISCORD_GUILD_ID,
    token: process.env.DISCORD_BOT_TOKEN,
  };
  const state: State = {
    order: {
      orderId: "CMD-ACTIONS-01",
      factionId: faction.factionId,
      requesterId: "requester-id",
      status: "PENDING",
    },
    roles: ["artisan-role"],
    member: { memberId: "artisan-a", displayName: "Artisan A", role: UserRole.PLAYER, status: "ACTIVE" },
    transitions: [],
  };
  process.env.DISCORD_GUILD_ID = "323456789012345678";
  process.env.DISCORD_BOT_TOKEN = "test-token";
  botService.findMemberByDiscordId = async (id: string) => ({
    memberId: id === discordB ? "artisan-b" : state.member.memberId,
    displayName: id === discordB ? "Artisan B" : state.member.displayName,
    username: "artisan",
    role: state.member.role,
    status: state.member.status,
    discordId: id,
  });
  (factionsService as any).get = async () => faction;
  (ordersRepository as any).findByDiscordChannelId = async (id: string) => id === channelId ? { ...state.order } : null;
  (ordersRepository as any).findById = async (id: string) => id === state.order.orderId ? { ...state.order } : null;
  (ordersRepository as any).claim = async (_id: string, memberId: string, displayName: string) => {
    if (state.order.status !== "PENDING") return null;
    if (state.order.assignedToId && state.order.assignedToId !== memberId) return null;
    state.order.assignedToId = memberId;
    state.order.assignedToName = displayName;
    return { ...state.order };
  };
  (ordersRepository as any).transitionStatus = async (id: string, from: string, to: string, assignee?: string) => {
    state.transitions.push([id, from, to, assignee]);
    if (id !== state.order.orderId || state.order.status !== from || (assignee && state.order.assignedToId !== assignee)) return null;
    state.order.status = to;
    return { ...state.order };
  };
  globalThis.fetch = (async () => ({
    ok: true,
    json: async () => ({ roles: state.roles }),
  })) as unknown as typeof fetch;
  try {
    return await run(state);
  } finally {
    botService.findMemberByDiscordId = originals.findMember;
    factionsService.get = originals.getFaction;
    ordersRepository.findByDiscordChannelId = originals.findByChannel;
    ordersRepository.claim = originals.claim;
    ordersRepository.findById = originals.findById;
    ordersRepository.transitionStatus = originals.transition;
    globalThis.fetch = originals.fetch;
    if (originals.guildId === undefined) delete process.env.DISCORD_GUILD_ID;
    else process.env.DISCORD_GUILD_ID = originals.guildId;
    if (originals.token === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = originals.token;
  }
}

test("Discord artisan can claim and progress an order sequentially", async () => {
  await withActionMocks(async (state) => {
    const claimed = await factionsService.applyDiscordOrderAction(discordA, channelId, "CLAIM");
    assert.equal(claimed.assignedToId, "artisan-a");
    assert.equal(claimed.assignedToName, "Artisan A");
    assert.equal((await factionsService.applyDiscordOrderAction(discordA, channelId, "ACCEPT")).status, "ACCEPTED");
    assert.equal((await factionsService.applyDiscordOrderAction(discordA, channelId, "START")).status, "IN_PROGRESS");
    assert.equal((await factionsService.applyDiscordOrderAction(discordA, channelId, "READY")).status, "READY");
    assert.deepEqual(state.transitions.map(([, from, to]) => [from, to]), [
      ["PENDING", "ACCEPTED"], ["ACCEPTED", "IN_PROGRESS"], ["IN_PROGRESS", "READY"],
    ]);
  });
});

test("unlinked faction role cannot claim; another active artisan cannot steal an assignment", async () => {
  await withActionMocks(async (state) => {
    state.roles = ["unrelated-role"];
    await assert.rejects(
      factionsService.applyDiscordOrderAction(discordA, channelId, "CLAIM"),
      (error: unknown) => (error as { code?: string }).code === "FACTION_MEMBERSHIP_REQUIRED",
    );
    state.roles = ["artisan-role"];
    await factionsService.applyDiscordOrderAction(discordA, channelId, "CLAIM");
    await assert.rejects(
      factionsService.applyDiscordOrderAction(discordB, channelId, "CLAIM"),
      (error: unknown) => (error as { code?: string }).code === "ORDER_ALREADY_CLAIMED",
    );
  });
});

test("two simultaneous claims have one winner", async () => {
  await withActionMocks(async (state) => {
    const results = await Promise.allSettled([
      factionsService.applyDiscordOrderAction(discordA, channelId, "CLAIM"),
      factionsService.applyDiscordOrderAction(discordB, channelId, "CLAIM"),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(results.filter((result) => result.status === "rejected").length, 1);
    assert.ok(["artisan-a", "artisan-b"].includes(state.order.assignedToId));
  });
});

test("claim and progression repository writes are conditional atomic updates", async () => {
  const original = (Order as any).findOneAndUpdate;
  const captured: Array<{ filter: Record<string, unknown>; update: Record<string, unknown> }> = [];
  (Order as any).findOneAndUpdate = (filter: Record<string, unknown>, update: Record<string, unknown>) => {
    captured.push({ filter, update });
    return { lean: async () => ({ orderId: "CMD-ACTIONS-01" }) };
  };
  try {
    await ordersRepository.claim("CMD-ACTIONS-01", "artisan-a", "Artisan A");
    await ordersRepository.transitionStatus("CMD-ACTIONS-01", "PENDING", "ACCEPTED", "artisan-a");
    await ordersRepository.updateStatus("CMD-ACTIONS-01", "READY", "COMPLETED");
    await ordersRepository.markArchived("CMD-ACTIONS-01");
    assert.equal(captured[0].filter.status, "PENDING");
    assert.ok(Array.isArray(captured[0].filter.$or));
    assert.deepEqual(captured[0].update.$set, { assignedToId: "artisan-a", assignedToName: "Artisan A" });
    assert.equal(captured[1].filter.status, "PENDING");
    assert.equal(captured[1].filter.assignedToId, "artisan-a");
    assert.equal((captured[1].update.$set as Record<string, unknown>).status, "ACCEPTED");
    assert.equal(captured[2].filter.status, "READY");
    assert.ok(Array.isArray(captured[2].filter.$or), "web transition excludes archived orders");
    assert.equal((captured[2].update.$set as Record<string, unknown>).status, "COMPLETED");
    assert.equal(captured[3].filter.status, "COMPLETED", "archiving is conditional on terminal status");
  } finally {
    (Order as any).findOneAndUpdate = original;
  }
});

test("Discord actions reject skipped transitions and unassigned members", async () => {
  await withActionMocks(async (state) => {
    await assert.rejects(
      factionsService.applyDiscordOrderAction(discordA, channelId, "START"),
      (error: unknown) => (error as { code?: string }).code === "INVALID_TRANSITION",
    );
    state.order.assignedToId = "someone-else";
    await assert.rejects(
      factionsService.applyDiscordOrderAction(discordA, channelId, "ACCEPT"),
      (error: unknown) => (error as { code?: string }).code === "ORDER_NOT_ASSIGNED_TO_MEMBER",
    );
    assert.equal(state.transitions.length, 0);
  });
});

test("only requester or global admin can complete a READY order", async () => {
  await withActionMocks(async (state) => {
    state.order.status = "READY";
    state.order.assignedToId = "artisan-a";
    await assert.rejects(
      factionsService.applyDiscordOrderAction(discordA, channelId, "COMPLETE"),
      (error: unknown) => (error as { code?: string }).code === "COMPLETION_FORBIDDEN",
    );

    state.member.memberId = "another-active-member";
    await assert.rejects(
      factionsService.applyDiscordOrderAction(discordB, channelId, "COMPLETE"),
      (error: unknown) => (error as { code?: string }).code === "COMPLETION_FORBIDDEN",
    );

    state.member.memberId = "requester-id";
    assert.equal((await factionsService.applyDiscordOrderAction(discordA, channelId, "COMPLETE")).status, "COMPLETED");

    state.order.status = "READY";
    state.member.memberId = "admin-id";
    state.member.role = UserRole.ADMIN;
    assert.equal((await factionsService.applyDiscordOrderAction(discordA, channelId, "COMPLETE")).status, "COMPLETED");
  });
});

test("requester may complete through the site route, but a faction manager may not", async () => {
  const originalFindOrder = ordersRepository.findById;
  const originalUpdate = ordersRepository.updateStatus;
  const originalCanManage = (factionsService as any).canManage;
  let updated = false;
  (ordersRepository as any).findById = async () => ({ orderId: "CMD-ACTIONS-01", requesterId: "requester-id", factionId: faction.factionId, status: "READY" });
  (ordersRepository as any).updateStatus = async (_id: string, expected: string, next: string) => {
    assert.equal(expected, "READY");
    assert.equal(next, "COMPLETED");
    updated = true;
    return { status: "COMPLETED" };
  };
  (factionsService as any).canManage = async () => true;
  try {
    await assert.rejects(
      factionsService.updateStatus({ id: "leader-id", role: UserRole.PLAYER } as any, "CMD-ACTIONS-01", "COMPLETED"),
      /demandeur initial ou un administrateur/,
    );
    assert.equal(updated, false);
    const order = await factionsService.updateStatus({ id: "requester-id", role: UserRole.PLAYER } as any, "CMD-ACTIONS-01", "COMPLETED");
    assert.equal(order?.status, "COMPLETED");
    assert.equal(updated, true);
  } finally {
    ordersRepository.findById = originalFindOrder;
    ordersRepository.updateStatus = originalUpdate;
    (factionsService as any).canManage = originalCanManage;
  }
});



test("archived orders reject Discord actions before any transition", async () => {
  await withActionMocks(async (state) => {
    state.order.archivedAt = new Date();
    await assert.rejects(
      factionsService.applyDiscordOrderAction(discordA, channelId, "ACCEPT"),
      (error: unknown) => (error as { code?: string }).code === "ORDER_ARCHIVED",
    );
    assert.equal(state.transitions.length, 0);
  });
});
\n

test("bot archive endpoint logic refuses non-completed orders and is idempotent after completion", async () => {
  const originalFindOrder = ordersRepository.findById;
  const originalArchive = ordersRepository.markArchived;
  let archived = false;
  const orderState: Record<string, any> = {
    orderId: "CMD-ACTIONS-01",
    status: "READY",
  };
  (ordersRepository as any).findById = async () => ({ ...orderState });
  (ordersRepository as any).markArchived = async () => {
    archived = true;
    orderState.archivedAt = new Date();
    return { ...orderState };
  };
  try {
    await assert.rejects(factionsService.archiveForBot("CMD-ACTIONS-01"), /Seule une commande terminée/);
    assert.equal(archived, false);
    orderState.status = "COMPLETED";
    const first = await factionsService.archiveForBot("CMD-ACTIONS-01");
    assert.ok(first?.archivedAt);
    assert.equal(archived, true);
    const second = await factionsService.archiveForBot("CMD-ACTIONS-01");
    assert.ok(second?.archivedAt);
  } finally {
    ordersRepository.findById = originalFindOrder;
    ordersRepository.markArchived = originalArchive;
  }
});

test("Discord action endpoint requires bot auth and accepts only Discord identity, channel, and action", async () => {
  const originalApiKey = process.env.PACTE_BOT_API_KEY;
  const originalAction = factionsService.applyDiscordOrderAction;
  const calls: unknown[][] = [];
  process.env.PACTE_BOT_API_KEY = "discord-order-action-test-key";
  (factionsService as any).applyDiscordOrderAction = async (...args: unknown[]) => {
    calls.push(args);
    return { orderId: "CMD-ACTIONS-01", status: "ACCEPTED" };
  };
  const app = express();
  app.use(express.json());
  app.use("/api/factions/internal/bot", factionsBotRoutes);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  try {
    const path = `http://127.0.0.1:${address.port}/api/factions/internal/bot/orders/actions`;
    const denied = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ discordId: discordA, channelId, action: "ACCEPT" }),
    });
    assert.equal(denied.status, 401);
    const rejectedFields = await fetch(path, {
      method: "POST",
      headers: { Authorization: "Bearer discord-order-action-test-key", "Content-Type": "application/json" },
      body: JSON.stringify({ discordId: discordA, channelId, action: "ACCEPT", requesterId: "forged" }),
    });
    assert.equal(rejectedFields.status, 400);
    const accepted = await fetch(path, {
      method: "POST",
      headers: { Authorization: "Bearer discord-order-action-test-key", "Content-Type": "application/json" },
      body: JSON.stringify({ discordId: discordA, channelId, action: "ACCEPT" }),
    });
    assert.equal(accepted.status, 200);
    assert.deepEqual(calls, [[discordA, channelId, "ACCEPT"]]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    factionsService.applyDiscordOrderAction = originalAction;
    if (originalApiKey === undefined) delete process.env.PACTE_BOT_API_KEY;
    else process.env.PACTE_BOT_API_KEY = originalApiKey;
  }
});
