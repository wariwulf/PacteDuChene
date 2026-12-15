import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import type { AddressInfo } from "node:net";
import { Order } from "./factions.model";
import { factionsRepository, ordersRepository } from "./factions.repository";
import { DiscordOrderLinkError, factionsService } from "./factions.service";
import { factionsBotRoutes } from "./factions.routes";

const parentChannelId = "1549033519433515099";
const threadId = "1549033519433515100";
const messageId = "1549033519433515101";

async function withBotRouter<T>(run: (baseUrl: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use("/api/factions/internal/bot", factionsBotRoutes);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  try {
    return await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

async function withRepositoryMocks<T>(run: (state: {
  order: Record<string, unknown> | null;
  calls: unknown[][];
  setOrder(order: Record<string, unknown> | null): void;
}) => Promise<T>): Promise<T> {
  const originalFindOrder = ordersRepository.findById;
  const originalFindFaction = factionsRepository.findById;
  const originalAttach = ordersRepository.attachDiscord;
  const state = {
    order: { orderId: "CMD-TEST-01", factionId: "guilde-des-artisans" } as Record<string, unknown> | null,
    calls: [] as unknown[][],
  };
  (ordersRepository as any).findById = async () => state.order ? { ...state.order } : null;
  (factionsRepository as any).findById = async (factionId: string) => factionId === "guilde-des-artisans"
    ? { factionId, orderChannelId: parentChannelId }
    : null;
  (ordersRepository as any).attachDiscord = async (...args: unknown[]) => {
    state.calls.push(args);
    const [orderId, parent, thread, message] = args.map(String);
    if (!state.order || state.order.orderId !== orderId) return null;
    if (state.order.discordThreadId && state.order.discordThreadId !== thread) return null;
    Object.assign(state.order, {
      discordParentChannelId: parent,
      discordThreadId: thread,
      discordMessageId: message,
    });
    return { ...state.order };
  };
  try {
    return await run({ order: state.order, calls: state.calls, setOrder(value) { state.order = value; } });
  } finally {
    ordersRepository.findById = originalFindOrder;
    factionsRepository.findById = originalFindFaction;
    ordersRepository.attachDiscord = originalAttach;
  }
}

test("Discord linking validates identifiers, faction parent, and order existence", async () => {
  await withRepositoryMocks(async ({ setOrder }) => {
    await assert.rejects(
      factionsService.attachDiscord("CMD-TEST-01", "not-a-snowflake", threadId, messageId),
      (error: unknown) => error instanceof DiscordOrderLinkError && error.code === "INVALID_DISCORD_ID",
    );
    await assert.rejects(
      factionsService.attachDiscord("CMD-TEST-01", "1549033519433515199", threadId, messageId),
      (error: unknown) => error instanceof DiscordOrderLinkError && error.code === "INVALID_PARENT_CHANNEL",
    );
    setOrder(null);
    await assert.rejects(
      factionsService.attachDiscord("CMD-MISSING", parentChannelId, threadId, messageId),
      (error: unknown) => error instanceof DiscordOrderLinkError && error.statusCode === 404,
    );
  });
});

test("Discord linking records the configured parent and is idempotent for the same thread", async () => {
  await withRepositoryMocks(async ({ calls }) => {
    const first = await factionsService.attachDiscord("CMD-TEST-01", parentChannelId, threadId, messageId);
    const repeated = await factionsService.attachDiscord("CMD-TEST-01", parentChannelId, threadId, messageId);
    assert.equal(first?.discordParentChannelId, parentChannelId);
    assert.equal(first?.discordThreadId, threadId);
    assert.equal(first?.discordMessageId, messageId);
    assert.equal(repeated?.discordThreadId, threadId);
    assert.equal(calls.length, 2);
  });
});

test("Discord linking never overwrites a different thread", async () => {
  await withRepositoryMocks(async ({ setOrder, calls }) => {
    setOrder({
      orderId: "CMD-TEST-01",
      factionId: "guilde-des-artisans",
      discordThreadId: "1549033519433515199",
    });
    await assert.rejects(
      factionsService.attachDiscord("CMD-TEST-01", parentChannelId, threadId, messageId),
      (error: unknown) => error instanceof DiscordOrderLinkError && error.code === "THREAD_ALREADY_LINKED",
    );
    assert.equal(calls.length, 0);
  });
});

test("repository attachment uses a conditional update to protect an existing thread", async () => {
  const originalFindOneAndUpdate = (Order as any).findOneAndUpdate;
  let captured: { filter: Record<string, unknown>; update: Record<string, unknown> } | undefined;
  (Order as any).findOneAndUpdate = (filter: Record<string, unknown>, update: Record<string, unknown>) => {
    captured = { filter, update };
    return { lean: async () => ({ orderId: "CMD-TEST-01" }) };
  };
  try {
    await ordersRepository.attachDiscord("CMD-TEST-01", parentChannelId, threadId, messageId);
    assert.equal(captured?.filter.orderId, "CMD-TEST-01");
    assert.ok(Array.isArray(captured?.filter.$or));
    assert.deepEqual(captured?.update.$set, {
      discordParentChannelId: parentChannelId,
      discordThreadId: threadId,
      discordMessageId: messageId,
    });
    assert.equal("status" in (captured?.update.$set as Record<string, unknown>), false);
  } finally {
    (Order as any).findOneAndUpdate = originalFindOneAndUpdate;
  }
});

test("internal Discord link route requires bot auth and rejects unrelated fields", async () => {
  const originalAttach = factionsService.attachDiscord;
  const originalApiKey = process.env.PACTE_BOT_API_KEY;
  const calls: unknown[][] = [];
  (factionsService as any).attachDiscord = async (...args: unknown[]) => {
    calls.push(args);
    return { orderId: "CMD-TEST-01", discordThreadId: threadId };
  };
  process.env.PACTE_BOT_API_KEY = "discord-attach-test-key";
  try {
    await withBotRouter(async (baseUrl) => {
      const path = "/api/factions/internal/bot/orders/CMD-TEST-01/discord";
      const unauthorized = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parentChannelId, threadId, messageId }),
      });
      assert.equal(unauthorized.status, 401);

      const withStatus = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { Authorization: "Bearer discord-attach-test-key", "Content-Type": "application/json" },
        body: JSON.stringify({ parentChannelId, threadId, messageId, status: "COMPLETED" }),
      });
      assert.equal(withStatus.status, 400);
      assert.equal(calls.length, 0);

      const linked = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { Authorization: "Bearer discord-attach-test-key", "Content-Type": "application/json" },
        body: JSON.stringify({ parentChannelId, threadId, messageId }),
      });
      assert.equal(linked.status, 200);
      assert.deepEqual(calls, [["CMD-TEST-01", parentChannelId, threadId, messageId]]);
    });
  } finally {
    factionsService.attachDiscord = originalAttach;
    if (originalApiKey === undefined) delete process.env.PACTE_BOT_API_KEY;
    else process.env.PACTE_BOT_API_KEY = originalApiKey;
  }
});
