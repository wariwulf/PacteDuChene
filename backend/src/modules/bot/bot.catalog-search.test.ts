import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Request, Response } from "express";
import router from "./bot.routes";
import * as botController from "./bot.controller";
import { paxDeiItemsService } from "../paxdei/paxdei.items.service";

async function withBotRouter<T>(run: (baseUrl: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(router);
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

async function invokeController(query: Record<string, unknown>) {
  let statusCode = 200;
  let body: unknown;
  const response = {
    status(code: number) { statusCode = code; return this; },
    json(value: unknown) { body = value; return this; },
  };
  await botController.searchPaxDeiItemsForBot(
    { query } as unknown as Request,
    response as unknown as Response,
  );
  return { statusCode, body };
}

test("internal bot catalog search returns the selected faction's expected item fields", async () => {
  const originalSearch = paxDeiItemsService.search;
  const originalApiKey = process.env.PACTE_BOT_API_KEY;
  let searchParams: Record<string, unknown> | undefined;
  (paxDeiItemsService as any).search = async (params: Record<string, unknown>) => {
    searchParams = params;
    return [{
      itemId: "sword_iron",
      name: "Épée en fer",
      imageUrl: "https://cdn.example/sword.png",
      externalUrl: "https://paxdei.example/sword",
      source: "gaming.tools",
      metadata: { internal: "must not be exposed" },
    }];
  };
  process.env.PACTE_BOT_API_KEY = "catalog-test-key";

  try {
    await withBotRouter(async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/paxdei/items/search?factionId=guilde-des-artisans&q=%C3%A9p%C3%A9e&limit=10`,
        { headers: { Authorization: "Bearer catalog-test-key" } },
      );
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        success: true,
        data: {
          items: [{
            itemId: "sword_iron",
            name: "Épée en fer",
            imageUrl: "https://cdn.example/sword.png",
            externalUrl: "https://paxdei.example/sword",
          }],
        },
      });
    });

    assert.deepEqual(searchParams, {
      factionId: "guilde-des-artisans",
      q: "épée",
      lang: "fr",
      limit: 10,
    });
  } finally {
    (paxDeiItemsService as any).search = originalSearch;
    if (originalApiKey === undefined) delete process.env.PACTE_BOT_API_KEY;
    else process.env.PACTE_BOT_API_KEY = originalApiKey;
  }
});

test("the route rejects requests without valid bot authentication", async () => {
  const originalApiKey = process.env.PACTE_BOT_API_KEY;
  process.env.PACTE_BOT_API_KEY = "catalog-test-key";
  try {
    await withBotRouter(async (baseUrl) => {
      const missing = await fetch(
        `${baseUrl}/paxdei/items/search?factionId=domaine-du-chene&q=bois`,
      );
      const invalid = await fetch(
        `${baseUrl}/paxdei/items/search?factionId=domaine-du-chene&q=bois`,
        { headers: { Authorization: "Bearer wrong-key" } },
      );
      assert.equal(missing.status, 401);
      assert.equal(invalid.status, 401);
    });
  } finally {
    if (originalApiKey === undefined) delete process.env.PACTE_BOT_API_KEY;
    else process.env.PACTE_BOT_API_KEY = originalApiKey;
  }
});

test("empty searches and invalid factions or limits are rejected without a catalog lookup", async () => {
  const originalSearch = paxDeiItemsService.search;
  let calls = 0;
  (paxDeiItemsService as any).search = async () => {
    calls += 1;
    return [];
  };

  try {
    const invalidQueries = [
      { factionId: "domaine-du-chene", q: " " },
      { factionId: "unknown-faction", q: "bois" },
      { factionId: "domaine-du-chene", q: "bois", limit: "0" },
      { factionId: "domaine-du-chene", q: "bois", limit: "26" },
      { factionId: "domaine-du-chene", q: "bois", limit: "2abc" },
      { factionId: "domaine-du-chene", q: "x".repeat(101) },
    ];
    for (const query of invalidQueries) {
      const result = await invokeController(query);
      assert.equal(result.statusCode, 400);
    }
    assert.equal(calls, 0);
  } finally {
    (paxDeiItemsService as any).search = originalSearch;
  }
});

test("catalog search errors are returned as gateway errors", async () => {
  const originalSearch = paxDeiItemsService.search;
  (paxDeiItemsService as any).search = async () => {
    throw new Error("catalogue indisponible");
  };

  try {
    const result = await invokeController({ factionId: "domaine-du-chene", q: "bois" });
    assert.equal(result.statusCode, 502);
    assert.deepEqual(result.body, {
      success: false,
      message: "catalogue indisponible",
    });
  } finally {
    (paxDeiItemsService as any).search = originalSearch;
  }
});
