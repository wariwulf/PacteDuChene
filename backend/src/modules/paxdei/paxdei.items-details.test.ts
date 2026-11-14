import assert from "node:assert/strict";
import test from "node:test";
import type { Response as ExpressResponse } from "express";
import type { AuthenticatedRequest } from "../../middleware/auth.middleware";
import { syncDetails } from "./paxdei.items.controller";
import { paxDeiItemsRepository } from "./paxdei.items.repository";
import {
  PaxDeiItemDetailsSyncError,
  paxDeiItemsService,
} from "./paxdei.items.service";
import type { PaxDeiItemData } from "./paxdei.items.types";

const itemId = "wearable_metal_head_pilgrim_boe_t2_common";
const itemUrl = `https://paxdei.gaming.tools/armor/${itemId}`;
const detailHtml =
  '<meta property="og:title" content="Pax Dei Forge: Pilgrim Helmet"><meta property="og:description" content="Official description. Tier: 2">';

async function withItemMocks(
  metadata: Record<string, unknown>,
  fetchMock: typeof fetch,
  run: (result: {
    fetchUrls: string[];
    fetchOptions: RequestInit[];
    writes: PaxDeiItemData[][];
  }) => Promise<void>,
) {
  const originalFindById = paxDeiItemsRepository.findById;
  const originalSaveDetails = paxDeiItemsRepository.saveDetails;
  const originalFetch = globalThis.fetch;
  const result = {
    fetchUrls: [] as string[],
    fetchOptions: [] as RequestInit[],
    writes: [] as PaxDeiItemData[][],
  };

  paxDeiItemsRepository.findById = async (id) =>
    ({
      itemId: id,
      name: "Pilgrim Helmet",
      names: { en: "Pilgrim Helmet" },
      imageUrl: "https://cdn.example/item.webp",
      externalUrl: "https://paxdei.gaming.tools/armor/old-url",
      source: "gaming.tools",
      syncedAt: new Date(0),
      metadata,
    }) as never;
  paxDeiItemsRepository.saveDetails = async (row) => {
    result.writes.push([row]);
  };
  globalThis.fetch = (async (input, init) => {
    result.fetchUrls.push(String(input));
    result.fetchOptions.push(init ?? {});
    return fetchMock(input, init);
  }) as typeof fetch;

  try {
    await run(result);
  } finally {
    paxDeiItemsRepository.findById = originalFindById;
    paxDeiItemsRepository.saveDetails = originalSaveDetails;
    globalThis.fetch = originalFetch;
  }
}

function htmlResponse(html = detailHtml): Response {
  return {
    ok: true,
    status: 200,
    text: async () => html,
  } as Response;
}

test("item detail URL fallback maps observed item prefixes to their categories", async () => {
  const cases: Array<[string, string]> = [
    ["wearable_metal_head_pilgrim_boe_t2_common", "armor"],
    ["wearable_leather_saddle_courser_t3_common", "mounts"],
    ["wearable_chest_starter_t0", "wearables"],
    ["wieldable_sword_2h_0_t4_uncommon", "weapons"],
    ["wieldable_offhand_shield_heater_t0_common", "shields"],
    ["wieldable_tool_build_hammer", "tools"],
    ["activatable_drink_ale_maxhp_17", "consumables"],
    ["projectile_bronze_head_arrow", "projectiles"],
    ["building_prop_basic_bed_01", "props"],
    ["building_prop_tableware_kettle_c", "buildingprops"],
    ["item_raw_material_gneiss", "materials"],
    ["item_weapon_sword", "weapons"],
    ["item_armor_helmet", "armor"],
    ["item_tool_hammer", "tools"],
    ["item_food_bread", "food"],
    ["item_consumable_potion", "consumables"],
    ["unknown_catalog_item", "items"],
  ];

  for (const [id, category] of cases) {
    await withItemMocks({}, async () => htmlResponse(), async ({ fetchUrls }) => {
      await paxDeiItemsService.syncItemDetails(id);
      assert.equal(
        fetchUrls[0],
        `https://paxdei.gaming.tools/fr/${category}/${encodeURIComponent(id)}`,
      );
    });
  }
});

test("validated metadata.url is reused and existing metadata is merged", async () => {
  await withItemMocks(
    { url: itemUrl, customField: "preserved", description: "Old description" },
    async () => htmlResponse(),
    async ({ fetchUrls, fetchOptions, writes }) => {
      const refreshed = await paxDeiItemsService.syncItemDetails(itemId);

      assert.equal(fetchUrls[0], itemUrl);
      assert.equal(fetchOptions[0].redirect, "error");
      assert.equal(refreshed.metadata?.description, "Official description.");
      assert.equal(refreshed.metadata?.tier, 2);
      assert.equal(refreshed.metadata?.customField, "preserved");
      assert.equal(writes[0][0].metadata?.description, "Official description.");
      assert.equal(writes[0][0].metadata?.customField, undefined, "detail writes only update keys actually owned by the detail sync");
      assert.ok(writes[0][0].metadata?.detailSyncedAt);
    },
  );

  const httpItemUrl = itemUrl.replace("https://", "http://");
  await withItemMocks(
    { url: httpItemUrl },
    async () => htmlResponse(),
    async ({ fetchUrls }) => {
      await paxDeiItemsService.syncItemDetails(itemId);
      assert.equal(fetchUrls[0], httpItemUrl);
    },
  );
});

test("a verified page with no description or tier is recorded as NO_DATA, not complete", async () => {
  await withItemMocks(
    { customField: "preserved" },
    async () => htmlResponse('<meta property="og:title" content="Pax Dei Forge: Item">'),
    async ({ writes }) => {
      const item = await paxDeiItemsService.syncItemDetails(itemId);
      assert.equal(item.metadata?.detailSyncStatus, "NO_DATA");
      assert.deepEqual(item.metadata?.detailSyncMissingFields, ["description", "tier"]);
      assert.equal(item.metadata?.detailSyncedAt, undefined);
      assert.equal(item.metadata?.customField, "preserved");
      assert.equal(writes.length, 1);
    },
  );
});

test("a 200 Cloudflare challenge cannot be marked as a successful empty detail result", async () => {
  await withItemMocks(
    {},
    async () => htmlResponse("<html><title>Just a moment...</title><body>cf-chl</body></html>"),
    async ({ writes }) => {
      await assert.rejects(
        () => paxDeiItemsService.syncItemDetails(itemId),
        (error: unknown) => error instanceof PaxDeiItemDetailsSyncError && error.stage === "gaming-tools-parse",
      );
      assert.equal(writes.length, 0);
    },
  );
});

test("HTTP redirects 301, 302, 307, and 308 are rejected without a second request", async () => {
  for (const status of [301, 302, 307, 308]) {
    await withItemMocks(
      {},
      async (_input, init) => {
        assert.equal(init?.redirect, "error");
        const response = {
          ok: false,
          status,
          headers: { get: () => "https://external.example/redirect-target" },
          text: async () => "",
        } as unknown as Response;

        if (init?.redirect === "error" && response.status >= 300 && response.status < 400) {
          throw Object.assign(new TypeError("fetch failed"), {
            cause: new Error(`unexpected redirect (${status})`),
          });
        }

        return response;
      },
      async ({ fetchUrls, fetchOptions, writes }) => {
        await assert.rejects(
          () => paxDeiItemsService.syncItemDetails(itemId),
          (error: unknown) =>
            error instanceof PaxDeiItemDetailsSyncError &&
            error.stage === "gaming-tools-redirect" &&
            /Redirection Gaming.Tools refusée/.test(error.message),
        );
        assert.equal(fetchUrls.length, 1);
        assert.equal(fetchOptions[0].redirect, "error");
        assert.equal(writes.length, 0);
      },
    );
  }
});

test("foreign, malformed, and absent metadata URLs are rejected in favor of the safe fallback", async () => {
  const candidates = [
    "https://evil.example/armor/" + itemId,
    "https://[invalid-url",
    undefined,
  ];

  for (const candidate of candidates) {
    await withItemMocks(
      { url: candidate },
      async () => htmlResponse(),
      async ({ fetchUrls }) => {
        await paxDeiItemsService.syncItemDetails(itemId);
        assert.equal(
          fetchUrls[0],
          `https://paxdei.gaming.tools/fr/armor/${itemId}`,
        );
      },
    );
  }
});

test("metadata URLs with mismatched item paths or unsupported categories are rejected", async () => {
  for (const url of [
    "https://paxdei.gaming.tools/armor/different-item",
    `https://paxdei.gaming.tools/unrecognized/${itemId}`,
    `https://paxdei.gaming.tools:8443/armor/${itemId}`,
  ]) {
    await withItemMocks({ url }, async () => htmlResponse(), async ({ fetchUrls }) => {
      await paxDeiItemsService.syncItemDetails(itemId);
      assert.equal(fetchUrls[0], `https://paxdei.gaming.tools/fr/armor/${itemId}`);
    });
  }
});

test("upstream HTTP errors retain their status and network errors retain their cause", async () => {
  await withItemMocks(
    {},
    async () => ({ ok: false, status: 403 }) as Response,
    async () => {
      await assert.rejects(
        () => paxDeiItemsService.syncItemDetails(itemId),
        (error: unknown) =>
          error instanceof PaxDeiItemDetailsSyncError &&
          error.stage === "gaming-tools-http" &&
          error.upstreamStatus === 403 &&
          /HTTP 403/.test(error.message),
      );
    },
  );

  await withItemMocks(
    {},
    async () => ({ ok: false, status: 429, headers: { get: () => "120" } }) as unknown as Response,
    async () => {
      await assert.rejects(
        () => paxDeiItemsService.syncItemDetails(itemId),
        (error: unknown) => error instanceof PaxDeiItemDetailsSyncError && error.upstreamStatus === 429 && error.retryAfterMs === 120_000,
      );
    },
  );

  await withItemMocks(
    {},
    async () => {
      const cause = Object.assign(new Error("DNS lookup failed"), {
        code: "ENOTFOUND",
      });
      throw Object.assign(new TypeError("fetch failed"), { cause });
    },
    async () => {
      await assert.rejects(
        () => paxDeiItemsService.syncItemDetails(itemId),
        (error: unknown) =>
          error instanceof PaxDeiItemDetailsSyncError &&
          error.stage === "gaming-tools-network" &&
          error.causeCode === "ENOTFOUND" &&
          /DNS lookup failed/.test(error.message),
      );
    },
  );

  await withItemMocks(
    {},
    async () => {
      throw new DOMException("Request timed out", "TimeoutError");
    },
    async () => {
      await assert.rejects(
        () => paxDeiItemsService.syncItemDetails(itemId),
        (error: unknown) =>
          error instanceof PaxDeiItemDetailsSyncError &&
          error.stage === "gaming-tools-network" &&
          error.causeName === "TimeoutError",
      );
    },
  );
});

test("HTTP failure diagnostics log only a safe URL, selected headers, and a redacted 500-character body excerpt", async () => {
  const originalWarn = console.warn;
  const logs: unknown[][] = [];
  console.warn = (...args: unknown[]) => logs.push(args);

  try {
    await withItemMocks(
      { url: itemUrl },
      async () => new Response(
        "Access denied. Authorization: Bearer bearer-secret; session=session-secret. ".repeat(12),
        {
          status: 403,
          headers: {
            "content-type": "text/html; charset=UTF-8",
            server: "cloudflare",
            "retry-after": "90",
            "cf-ray": "diagnostic-ray-id",
          },
        },
      ),
      async ({ fetchUrls }) => {
        await assert.rejects(
          () => paxDeiItemsService.syncItemDetails(itemId),
          (error: unknown) => error instanceof PaxDeiItemDetailsSyncError && error.upstreamStatus === 403,
        );
        assert.deepEqual(fetchUrls, [itemUrl], "the stored, validated metadata URL is used as-is");
      },
    );

    assert.equal(logs.length, 1);
    assert.equal(logs[0][0], "[PaxDei] Réponse HTTP non réussie de Gaming.Tools");
    const diagnostic = logs[0][1] as {
      status: number;
      requestedUrl: string;
      responseKind: string;
      headers: Record<string, string | undefined>;
      bodyExcerpt: string;
    };
    assert.equal(diagnostic.status, 403);
    assert.equal(diagnostic.requestedUrl, `https://paxdei.gaming.tools/armor/${itemId}`);
    assert.equal(diagnostic.responseKind, "cloudflare-fronted-access-denial");
    assert.equal(diagnostic.headers.contentType, "text/html; charset=UTF-8");
    assert.equal(diagnostic.headers.server, "cloudflare");
    assert.equal(diagnostic.headers.retryAfter, "90");
    assert.equal(diagnostic.headers.cfRay, "diagnostic-ray-id");
    assert.ok(diagnostic.bodyExcerpt.length <= 500);
    assert.match(diagnostic.bodyExcerpt, /Authorization=\[redacted\]/);
    assert.match(diagnostic.bodyExcerpt, /session=\[redacted\]/);
    assert.doesNotMatch(diagnostic.bodyExcerpt, /bearer-secret|session-secret/);
  } finally {
    console.warn = originalWarn;
  }
});

test("MongoDB read and write failures keep their diagnostic stage and code", async () => {
  const originalFindById = paxDeiItemsRepository.findById;
  const originalSaveDetails = paxDeiItemsRepository.saveDetails;
  const originalFetch = globalThis.fetch;

  try {
    paxDeiItemsRepository.findById = async () => {
      throw Object.assign(new Error("Mongo read failed"), { code: "ECONNREFUSED" });
    };
    await assert.rejects(
      () => paxDeiItemsService.syncItemDetails(itemId),
      (error: unknown) =>
        error instanceof PaxDeiItemDetailsSyncError &&
        error.stage === "mongodb-read" &&
        error.causeCode === "ECONNREFUSED",
    );

    paxDeiItemsRepository.findById = async (id) =>
      ({ itemId: id, name: "Item", metadata: {} }) as never;
    paxDeiItemsRepository.saveDetails = async () => {
      throw Object.assign(new Error("Mongo write failed"), { code: "E11000" });
    };
    globalThis.fetch = (async () => htmlResponse()) as typeof fetch;

    await assert.rejects(
      () => paxDeiItemsService.syncItemDetails(itemId),
      (error: unknown) =>
        error instanceof PaxDeiItemDetailsSyncError &&
        error.stage === "mongodb-write" &&
        error.causeCode === "E11000",
    );
  } finally {
    paxDeiItemsRepository.findById = originalFindById;
    paxDeiItemsRepository.saveDetails = originalSaveDetails;
    globalThis.fetch = originalFetch;
  }
});

test("controller logs item, stage, and upstream status without hiding the API message", async () => {
  const originalSync = paxDeiItemsService.syncItemDetails;
  const originalConsoleError = console.error;
  const logs: unknown[][] = [];
  let responseStatus = 200;
  let responseBody: unknown;

  paxDeiItemsService.syncItemDetails = async () => {
    throw new PaxDeiItemDetailsSyncError(
      `Gaming.Tools a répondu HTTP 403 pour ${itemId}.`,
      "gaming-tools-http",
      403,
    );
  };
  console.error = (...args: unknown[]) => logs.push(args);
  const res: Record<string, (value: any) => any> = {};
  res.status = (status: number) => {
    responseStatus = status;
    return res;
  };
  res.json = (body: unknown) => {
    responseBody = body;
    return res;
  };

  try {
    await syncDetails(
      { params: { itemId } } as unknown as AuthenticatedRequest,
      res as unknown as ExpressResponse,
    );

    assert.equal(responseStatus, 502);
    assert.equal(
      (responseBody as { message: string }).message,
      `Gaming.Tools a répondu HTTP 403 pour ${itemId}.`,
    );
    assert.equal(logs.length, 1);
    assert.equal(logs[0][0], "[PaxDei] Échec de synchronisation des détails");
    assert.equal((logs[0][1] as { itemId: string }).itemId, itemId);
    assert.equal((logs[0][1] as { stage: string }).stage, "gaming-tools-http");
    assert.equal((logs[0][1] as { upstreamStatus: number }).upstreamStatus, 403);

    paxDeiItemsService.syncItemDetails = async () => {
      throw new PaxDeiItemDetailsSyncError(
        `Redirection Gaming.Tools refusée pour ${itemId}.`,
        "gaming-tools-redirect",
      );
    };
    await syncDetails(
      { params: { itemId } } as unknown as AuthenticatedRequest,
      res as unknown as ExpressResponse,
    );
    assert.equal((responseBody as { message: string }).message, `Redirection Gaming.Tools refusée pour ${itemId}.`);
    assert.equal(logs.length, 2);
    assert.equal((logs[1][1] as { stage: string }).stage, "gaming-tools-redirect");
    assert.equal((logs[1][1] as { upstreamStatus?: number }).upstreamStatus, undefined);
  } finally {
    paxDeiItemsService.syncItemDetails = originalSync;
    console.error = originalConsoleError;
  }
});
