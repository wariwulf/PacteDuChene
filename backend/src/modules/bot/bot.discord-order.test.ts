import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import type { AddressInfo } from "node:net";
import router from "./bot.routes";
import { factionsService } from "../factions/factions.service";

async function withBotRouter<T>(run: (baseUrl: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use("/api/internal/bot", router);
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

test("the internal creation route requires bot auth and returns a safe confirmation", async () => {
  const originalCreate = factionsService.createOrderFromDiscord;
  const originalApiKey = process.env.PACTE_BOT_API_KEY;
  const calls: unknown[][] = [];
  (factionsService as any).createOrderFromDiscord = async (...args: unknown[]) => {
    calls.push(args);
    return {
      order: {
        _id: "mongo-order-id",
        orderId: "CMD-TEST-01",
        sequenceNumber: 7,
        kind: "CRAFT",
        visibility: "PUBLIC",
        status: "PENDING",
        requesterId: "must-not-be-returned",
        items: [{ itemId: "iron_sword", name: "Épée en fer", quantity: 3 }],
        recipeIngredients: [{ itemId: "iron", name: "Fer", quantity: 6 }],
      },
      faction: { factionId: "guilde-des-artisans", name: "Guilde des Artisans" },
    };
  };
  process.env.PACTE_BOT_API_KEY = "order-test-key";

  try {
    await withBotRouter(async (baseUrl) => {
      const path = "/api/internal/bot/factions/guilde-des-artisans/orders";
      const unauthorized = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ discordId: "123456789012345678", itemId: "iron_sword", quantity: 3 }),
      });
      assert.equal(unauthorized.status, 401);

      const forgedRequester = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: {
          Authorization: "Bearer order-test-key",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          discordId: "123456789012345678",
          itemId: "iron_sword",
          quantity: 3,
          requesterId: "forged-member-id",
        }),
      });
      assert.equal(forgedRequester.status, 400);
      assert.equal(calls.length, 0);

      const created = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: {
          Authorization: "Bearer order-test-key",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          discordId: "123456789012345678",
          itemId: "iron_sword",
          quantity: 3,
        }),
      });
      assert.equal(created.status, 201);
      assert.deepEqual(await created.json(), {
        success: true,
        data: {
          order: {
            id: "mongo-order-id",
            orderId: "CMD-TEST-01",
            sequenceNumber: 7,
            faction: { factionId: "guilde-des-artisans", name: "Guilde des Artisans" },
            item: { itemId: "iron_sword", name: "Épée en fer", quantity: 3 },
            items: [{ itemId: "iron_sword", name: "Épée en fer", quantity: 3 }],
            recipeIngredients: [{ itemId: "iron", name: "Fer", quantity: 6 }],
            kind: "CRAFT",
            visibility: "PUBLIC",
            status: "PENDING",
          },
        },
      });
    });
    assert.deepEqual(calls, [["123456789012345678", "guilde-des-artisans", "iron_sword", 3]]);
  } finally {
    factionsService.createOrderFromDiscord = originalCreate;
    if (originalApiKey === undefined) delete process.env.PACTE_BOT_API_KEY;
    else process.env.PACTE_BOT_API_KEY = originalApiKey;
  }
});

test("internal route hides unexpected creation errors", async () => {
  const originalCreate = factionsService.createOrderFromDiscord;
  const originalApiKey = process.env.PACTE_BOT_API_KEY;
  const originalConsoleError = console.error;
  (factionsService as any).createOrderFromDiscord = async () => {
    throw new Error("database connection details must stay private");
  };
  console.error = () => undefined;
  process.env.PACTE_BOT_API_KEY = "order-test-key";

  try {
    await withBotRouter(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/internal/bot/factions/domaine-du-chene/orders`, {
        method: "POST",
        headers: {
          Authorization: "Bearer order-test-key",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ discordId: "123456789012345678", itemId: "wood", quantity: 1 }),
      });
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), {
        success: false,
        code: "ORDER_CREATION_FAILED",
        message: "Impossible de créer la commande pour le moment.",
      });
    });
  } finally {
    factionsService.createOrderFromDiscord = originalCreate;
    console.error = originalConsoleError;
    if (originalApiKey === undefined) delete process.env.PACTE_BOT_API_KEY;
    else process.env.PACTE_BOT_API_KEY = originalApiKey;
  }
});
