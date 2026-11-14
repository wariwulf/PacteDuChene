import assert from "node:assert/strict";
import test from "node:test";
import { PaxDeiItem } from "./paxdei.items.model";
import { paxDeiItemsService } from "./paxdei.items.service";

function assignPath(target: Record<string, unknown>, dottedPath: string, value: unknown) {
  const parts = dottedPath.split(".");
  let cursor = target;
  for (const part of parts.slice(0, -1)) {
    cursor[part] = cursor[part] && typeof cursor[part] === "object" ? cursor[part] : {};
    cursor = cursor[part] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]] = value;
}

test("catalog refresh merges raw metadata without erasing enriched descriptions, tiers, or other fields", async () => {
  const originalBulkWrite = PaxDeiItem.bulkWrite;
  const originalFetch = globalThis.fetch;
  let rawMetadata: Record<string, unknown> = {};
  let writes: Array<Record<string, unknown>> = [];
  const enriched: Record<string, unknown> = {
    description: "Description enriched from the details page",
    tier: 3,
    detailSyncedAt: "2026-11-13T10:00:00.000Z",
    detailSyncCheckedAt: "2026-11-13T10:05:00.000Z",
    detailSyncStatus: "PARTIAL",
    detailSyncMissingFields: ["tier"],
    detailSyncCustomValue: "enriched",
    customMetadata: { usefulFlag: true, retained: "yes" },
  };
  PaxDeiItem.bulkWrite = (async (operations: any[]) => {
    writes = operations.map((operation) => operation.updateOne.update.$set as Record<string, unknown>);
    const set = writes[0];
    assert.equal(Object.hasOwn(set, "metadata"), false, "catalog sync must not replace the metadata document");
    rawMetadata = structuredClone(enriched);
    for (const [path, value] of Object.entries(set)) {
      if (path.startsWith("metadata.")) assignPath(rawMetadata, path.slice("metadata.".length), value);
    }
    return {} as never;
  }) as typeof PaxDeiItem.bulkWrite;
  globalThis.fetch = (async () => ({
    ok: true,
    json: async () => ({
      wearable_example_t3_common: {
        name: { en: "Example" },
        description: "   ",
        tier: null,
        detailSyncedAt: null,
        detailSyncCheckedAt: "unexpected-upstream-value",
        detailSyncStatus: "COMPLETE",
        detailSyncMissingFields: [],
        detailSyncCustomValue: "overwrite",
        rawFlag: "refreshed",
      },
      another: { name: { en: "Another" }, tier: "4", description: "new" },
      third: { name: { en: "Third" }, tier: 0, description: "" },
    }),
  })) as unknown as typeof fetch;

  try {
    assert.equal(await paxDeiItemsService.syncCatalog(), 3);

    assert.equal(rawMetadata.description, enriched.description);
    assert.equal(rawMetadata.tier, enriched.tier);
    assert.equal(rawMetadata.detailSyncedAt, enriched.detailSyncedAt);
    assert.equal(rawMetadata.detailSyncCheckedAt, enriched.detailSyncCheckedAt);
    assert.equal(rawMetadata.detailSyncStatus, enriched.detailSyncStatus);
    assert.deepEqual(rawMetadata.detailSyncMissingFields, enriched.detailSyncMissingFields);
    assert.equal(rawMetadata.detailSyncCustomValue, enriched.detailSyncCustomValue);
    assert.deepEqual(rawMetadata.customMetadata, enriched.customMetadata);
    assert.equal(rawMetadata.rawFlag, "refreshed");
    assert.equal(writes[1]["metadata.tier"], "4");
    assert.equal(writes[1]["metadata.description"], "new");
    assert.equal(Object.hasOwn(writes[2], "metadata.tier"), false);
    assert.equal(Object.hasOwn(writes[2], "metadata.description"), false);
  } finally {
    PaxDeiItem.bulkWrite = originalBulkWrite;
    globalThis.fetch = originalFetch;
  }
});
