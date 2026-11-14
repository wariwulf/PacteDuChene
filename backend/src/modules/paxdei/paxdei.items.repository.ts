import { PaxDeiItem } from "./paxdei.items.model";
import { PaxDeiItemData } from "./paxdei.items.types";

function isValidTier(value: unknown) {
  const tier = typeof value === "number" ? value : typeof value === "string" && /^[1-5]$/.test(value) ? Number(value) : Number.NaN;
  return Number.isInteger(tier) && tier >= 1 && tier <= 5;
}

function flattenMetadata(value: Record<string, unknown>, prefix = "metadata.", output: Record<string, unknown> = {}) {
  for (const [key, child] of Object.entries(value)) {
    if (!key || key.includes(".") || key.startsWith("$")) continue;
    // These fields belong to the explicit detail-sync workflow. Raw catalog
    // feeds must never set or clear them, even if an upstream key collides.
    if (/^detailSync/i.test(key)) continue;
    if (child && typeof child === "object" && !Array.isArray(child) && !(child instanceof Date)) {
      flattenMetadata(child as Record<string, unknown>, `${prefix}${key}.`, output);
      continue;
    }
    if (key === "description" && (typeof child !== "string" || !child.trim())) continue;
    if (key === "tier" && !isValidTier(child)) continue;
    output[`${prefix}${key}`] = child;
  }
  return output;
}

export class PaxDeiItemsRepository {
  async findById(itemId: string) {
    return PaxDeiItem.findOne({ itemId }).lean();
  }

  async search(
    query: string,
    lang = "fr",
    limit = 25,
    allowedItemIds?: readonly string[],
  ) {
    const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 50);
    const q = query.trim();

    const scope =
      allowedItemIds === undefined
        ? {}
        : { itemId: { $in: [...allowedItemIds] } };

    if (q === "") {
      return PaxDeiItem.find(scope)
        .sort({ name: 1 })
        .limit(safeLimit)
        .lean();
    }

    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(escaped, "i");
    const langField = `names.${lang}`;

    return PaxDeiItem.find({
      ...scope,
      $or: [
        { name: regex },
        { [`${langField}`]: regex },
        { "names.fr": regex },
        { "names.en": regex },
        { itemId: regex },
      ],
    })
      .sort({ name: 1 })
      .limit(safeLimit)
      .lean();
  }

  async count() {
    return PaxDeiItem.countDocuments();
  }

  async allItemIds() {
    return (await PaxDeiItem.distinct("itemId")) as string[];
  }

  async latestSync() {
    const item = await PaxDeiItem.findOne({})
      .sort({ syncedAt: -1 })
      .select("syncedAt")
      .lean();
    return item?.syncedAt ?? null;
  }

  async upsertMany(items: PaxDeiItemData[]) {
    await this.upsertCatalogMany(items);
  }

  /**
   * General catalog refreshes only set metadata keys supplied by the source.
   * Dot-path updates keep detail-sync fields and unrelated metadata intact,
   * even when a catalog refresh overlaps a detail update.
   */
  async upsertCatalogMany(items: PaxDeiItemData[]) {
    if (!items.length) return;
    const operations = items.map((item) => {
      const set: Record<string, unknown> = {
        itemId: item.itemId,
        name: item.name,
        names: item.names ?? {},
        imageUrl: item.imageUrl ?? "",
        externalUrl: item.externalUrl ?? "",
        source: item.source,
        syncedAt: item.syncedAt ?? new Date(),
      };
      Object.assign(set, flattenMetadata(item.metadata ?? {}));
      return {
        updateOne: {
          filter: { itemId: item.itemId },
          update: { $set: set },
          upsert: true,
        },
      };
    });
    await PaxDeiItem.bulkWrite(operations, { ordered: false });
  }

  async saveDetails(item: PaxDeiItemData) {
    const set: Record<string, unknown> = {
      name: item.name,
      imageUrl: item.imageUrl ?? "",
      externalUrl: item.externalUrl ?? "",
    };
    for (const [key, value] of Object.entries(item.metadata ?? {})) {
      if (!key || key.includes(".") || key.startsWith("$")) continue;
      set[`metadata.${key}`] = value;
    }
    await PaxDeiItem.updateOne({ itemId: item.itemId }, { $set: set });
  }

  async detailsSnapshot() {
    return PaxDeiItem.find({}, { itemId: 1, metadata: 1 }).lean();
  }
}

export const paxDeiItemsRepository = new PaxDeiItemsRepository();
