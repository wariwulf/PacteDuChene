import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import type { AddressInfo } from "node:net";
import { discordOrderPanelRepository } from "./factions.repository";
import { factionsBotRoutes } from "./factions.routes";

const channelId = "1549033248535879720";
const messageId = "1549033248535879721";
const token = "01234567-89ab-cdef-0123-456789abcdef";

async function withRouter<T>(run: (baseUrl: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use("/api/factions/internal/bot", factionsBotRoutes);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  try { return await run(`http://127.0.0.1:${address.port}`); }
  finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

test("order panel endpoints require bot auth and validate IDs without touching MongoDB", async () => {
  const previousKey = process.env.PACTE_BOT_API_KEY;
  process.env.PACTE_BOT_API_KEY = "test-bot-key";
  const originals = {
    get: discordOrderPanelRepository.get,
    claim: discordOrderPanelRepository.claim,
    complete: discordOrderPanelRepository.complete,
    release: discordOrderPanelRepository.release,
  };
  const calls: unknown[][] = [];
  (discordOrderPanelRepository as any).get = async () => ({ channelId, messageId });
  (discordOrderPanelRepository as any).claim = async (...args: unknown[]) => { calls.push(args); return { channelId, leaseToken: token }; };
  (discordOrderPanelRepository as any).complete = async (...args: unknown[]) => { calls.push(args); return { channelId, messageId }; };
  (discordOrderPanelRepository as any).release = async (...args: unknown[]) => { calls.push(args); return {}; };
  try {
    await withRouter(async (baseUrl) => {
      const unauthorized = await fetch(`${baseUrl}/api/factions/internal/bot/order-panel`);
      assert.equal(unauthorized.status, 401);
      const headers = { Authorization: "Bearer test-bot-key", "Content-Type": "application/json" };
      const invalid = await fetch(`${baseUrl}/api/factions/internal/bot/order-panel/claim`, {
        method: "POST", headers, body: JSON.stringify({ channelId: "bad", leaseToken: token }),
      });
      assert.equal(invalid.status, 400);
      const claim = await fetch(`${baseUrl}/api/factions/internal/bot/order-panel/claim`, {
        method: "POST", headers, body: JSON.stringify({ channelId, leaseToken: token }),
      });
      assert.equal(claim.status, 200);
      const complete = await fetch(`${baseUrl}/api/factions/internal/bot/order-panel/complete`, {
        method: "POST", headers, body: JSON.stringify({ channelId, messageId, leaseToken: token }),
      });
      assert.equal(complete.status, 200);
      assert.deepEqual(calls, [[channelId, token], [channelId, messageId, token]]);
    });
  } finally {
    discordOrderPanelRepository.get = originals.get;
    discordOrderPanelRepository.claim = originals.claim;
    discordOrderPanelRepository.complete = originals.complete;
    discordOrderPanelRepository.release = originals.release;
    if (previousKey === undefined) delete process.env.PACTE_BOT_API_KEY;
    else process.env.PACTE_BOT_API_KEY = previousKey;
  }
});
