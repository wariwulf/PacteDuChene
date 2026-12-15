import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { PaxDeiRecipeData } from "./paxdei.catalog.types";
import { paxDeiItemsRepository } from "./paxdei.items.repository";
import { paxDeiItemsService } from "./paxdei.items.service";
import { paxDeiRecipeRepository } from "./paxdei.recipe.repository";
import { paxDeiDataSyncService } from "./paxdei.data-sync.service";
import { Shop, ShopItem } from "../shops/shops.model";
import { paxDeiItemsRepository as shopItemsRepository } from "./paxdei.items.repository";
import { paxDeiItemsService as shopItemsService } from "./paxdei.items.service";
import { shopsService } from "../shops/shops.service";

test("catalogue reads stay local while explicit sync operations retain external refresh", async () => {
  const originalSearch = paxDeiItemsRepository.search;
  const originalFindById = paxDeiItemsRepository.findById;
  const originalLatestSync = paxDeiItemsRepository.latestSync;
  const originalUpsertMany = paxDeiItemsRepository.upsertMany;
  const originalUpsertCatalogMany = paxDeiItemsRepository.upsertCatalogMany;
  const originalSaveDetails = paxDeiItemsRepository.saveDetails;
  const originalFetch = globalThis.fetch;
  let latestSyncCalls = 0;
  let writeCalls = 0;
  const fetchUrls: string[] = [];

  paxDeiItemsRepository.search = async () => [
    { itemId: "local-sword", name: "Épée locale" },
  ] as never;
  paxDeiItemsRepository.findById = async (itemId) =>
    itemId === "local-sword"
      ? ({ itemId, name: "Épée locale", imageUrl: "https://cdn.example/sword.png", metadata: {} } as never)
      : null;
  paxDeiItemsRepository.latestSync = async () => {
    latestSyncCalls += 1;
    return new Date(0);
  };
  paxDeiItemsRepository.upsertMany = async () => {
    writeCalls += 1;
  };
  paxDeiItemsRepository.upsertCatalogMany = async () => {
    writeCalls += 1;
  };
  paxDeiItemsRepository.saveDetails = async () => {
    writeCalls += 1;
  };
  globalThis.fetch = (async (input) => {
    fetchUrls.push(String(input));
    if (String(input).includes("items.json")) {
      return {
        ok: true,
        json: async () => ({ "local-sword": { name: { en: "Sword" } } }),
      } as Response;
    }
    return {
      ok: true,
      text: async () => '<meta property="og:title" content="Pax Dei Forge: Local Sword"><meta property="og:description" content="Tier: 3"><meta property="og:image" content="https://cdn.example/sword.png">',
    } as Response;
  }) as typeof fetch;

  try {
    const searchResult = await paxDeiItemsService.search({ q: "sword" });
    assert.equal(searchResult[0].itemId, "local-sword");
    assert.equal((await paxDeiItemsService.get("local-sword")).name, "Épée locale");
    await assert.rejects(() => paxDeiItemsService.get("missing"), /introuvable/);
    assert.equal(latestSyncCalls, 0);
    assert.equal(writeCalls, 0);
    assert.deepEqual(fetchUrls, []);

    assert.equal(await paxDeiItemsService.syncCatalog(), 1);
    assert.equal(fetchUrls.length, 1);
    assert.equal(writeCalls, 1);

    const refreshed = await paxDeiItemsService.syncItemDetails("local-sword");
    assert.equal(refreshed.metadata?.tier, 3);
    assert.equal(fetchUrls.length, 2);
    assert.equal(writeCalls, 2);
  } finally {
    paxDeiItemsRepository.search = originalSearch;
    paxDeiItemsRepository.findById = originalFindById;
    paxDeiItemsRepository.latestSync = originalLatestSync;
    paxDeiItemsRepository.upsertMany = originalUpsertMany;
    paxDeiItemsRepository.upsertCatalogMany = originalUpsertCatalogMany;
    paxDeiItemsRepository.saveDetails = originalSaveDetails;
    globalThis.fetch = originalFetch;
  }
});

test("recipe lookup uses local rows and rejects missing or unusable recipes without curl", async () => {
  const childProcess = require("node:child_process") as Record<string, unknown>;
  const originalExecFile = childProcess.execFile;
  let externalProcessCalls = 0;
  childProcess.execFile = (...args: unknown[]) => {
    externalProcessCalls += 1;
    const callback = args.at(-1);
    if (typeof callback === "function") callback(new Error("External process blocked by test"));
  };

  try {
    const recipesService = await import("./paxdei.recipes.service");
    const originalFindByResult = paxDeiRecipeRepository.findByResultItemId;
    const originalFindByRecipe = paxDeiRecipeRepository.findByRecipeId;
    let resultRows: PaxDeiRecipeData[] = [];
    let recipeById: PaxDeiRecipeData | null = null;
    paxDeiRecipeRepository.findByResultItemId = async () => resultRows as never;
    paxDeiRecipeRepository.findByRecipeId = async () => recipeById as never;

    try {
      resultRows = [
        {
          recipeId: "recipe_sword",
          name: "Recette locale",
          sourceUrl: "https://paxdei.gaming.tools/recipe_sword",
          resultItemId: "sword",
          ingredients: [{ itemId: "iron", name: "Fer", quantity: 4 }],
          metadata: {},
          syncedAt: new Date(),
        },
      ];
      const stored = await recipesService.getRecipeForItem("sword");
      assert.equal(stored.ingredients[0].quantity, 4);
      assert.equal(stored.ingredientStatus, "AVAILABLE");

      resultRows = [];
      recipeById = null;
      await assert.rejects(
        () => recipesService.getRecipeForItem("missing"),
        (error: unknown) =>
          error instanceof recipesService.RecipeLookupError &&
          error.reason === "NOT_FOUND" &&
          /catalogue local MongoDB/.test(error.message),
      );

      resultRows = [
        {
          recipeId: "recipe_broken",
          name: "Recette invalide",
          sourceUrl: "local",
          resultItemId: "broken",
          ingredients: [{ name: "Fer", quantity: 0 }],
          metadata: {},
          syncedAt: new Date(),
        },
      ];
      await assert.rejects(
        () => recipesService.getRecipeForItem("broken"),
        (error: unknown) =>
          error instanceof recipesService.RecipeLookupError &&
          error.reason === "INVALID_RECIPE",
      );
      assert.equal(externalProcessCalls, 0);
    } finally {
      paxDeiRecipeRepository.findByResultItemId = originalFindByResult;
      paxDeiRecipeRepository.findByRecipeId = originalFindByRecipe;
    }
  } finally {
    childProcess.execFile = originalExecFile;
  }
});

test("explicit targeted recipe sync still downloads, parses, and upserts with mocked HTTP", async () => {
  const originalFetch = globalThis.fetch;
  const originalCount = paxDeiRecipeRepository.countExistingRecipeIds;
  const originalUpsert = paxDeiRecipeRepository.upsertMany;
  let upsertCount = 0;
  const html = readFileSync(join(process.cwd(), "recipe-test.html"), "utf8");

  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    text: async () => html,
  }) as Response) as typeof fetch;
  paxDeiRecipeRepository.countExistingRecipeIds = async () => 0;
  paxDeiRecipeRepository.upsertMany = async (rows) => {
    upsertCount += rows.length;
    return { saved: rows.length, errors: 0, rejectedRows: [] };
  };

  try {
    const report = await paxDeiDataSyncService.syncRecipesByIds([
      "recipe_wieldable_spear_2h_0_t4_uncommon",
    ]);
    assert.equal(report.downloaded, 1);
    assert.equal(report.validated, 1);
    assert.equal(report.saved, 1);
    assert.equal(upsertCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
    paxDeiRecipeRepository.countExistingRecipeIds = originalCount;
    paxDeiRecipeRepository.upsertMany = originalUpsert;
  }
});

test("shop article writes use MongoDB snapshots, preserve legacy rows, and reject missing links", async () => {
  const originalShopUpdateOne = (Shop as any).updateOne;
  const originalShopItemCreate = (ShopItem as any).create;
  const originalShopItemUpdate = (ShopItem as any).findOneAndUpdate;
  const originalFindById = shopItemsRepository.findById;
  const originalExternalGet = shopItemsService.get;
  let lookupCount = 0;
  let externalGetCalls = 0;

  (Shop as any).updateOne = async () => ({});
  (ShopItem as any).create = async (data: Record<string, unknown>) => data;
  (ShopItem as any).findOneAndUpdate = async (
    filter: { itemId: string },
    data: Record<string, unknown>,
  ) => ({
    ...data,
    itemId: filter.itemId,
  });
  shopItemsRepository.findById = async (itemId) => {
    lookupCount += 1;
    return itemId === "known-item"
      ? ({ itemId, name: "Nom Mongo", imageUrl: "https://cdn.example/item.png" } as never)
      : null;
  };
  shopItemsService.get = async () => {
    externalGetCalls += 1;
    throw new Error("Unexpected external item lookup");
  };

  try {
    const data = {
      itemId: "known-item",
      paxDeiItemId: "known-item",
      name: "Nom client",
      tier: 3,
      price: 42,
      stock: 7,
      currencyId: "bronze",
      purchaseLimit: 2,
      purchaseLimitWindowHours: 24,
    };
    const created = await shopsService.createItem("comptoir-des-racines", data);
    assert.equal(created.name, "Nom Mongo");
    assert.equal(created.paxDeiItemId, "known-item");
    assert.equal(created.price, 42);
    assert.equal(created.stock, 7);
    assert.equal(created.purchaseLimit, 2);

    const updated = await shopsService.updateItem("comptoir-des-racines", "known-item", data);
    assert.equal(updated.paxDeiItemId, "known-item");
    assert.equal(updated.price, 42);
    assert.equal(updated.stock, 7);

    const legacyInput = { ...data, itemId: "legacy-item", paxDeiItemId: undefined };
    const legacy = await shopsService.createItem("comptoir-des-racines", legacyInput);
    assert.equal(legacy.itemId, "legacy-item");
    assert.equal(legacy.paxDeiItemId, undefined);
    await shopsService.updateItem("comptoir-des-racines", "legacy-item", legacyInput);

    await assert.rejects(
      () => shopsService.createItem("comptoir-des-racines", { ...data, paxDeiItemId: "missing" }),
      /introuvable dans le catalogue MongoDB/,
    );
    assert.equal(lookupCount, 3);
    assert.equal(externalGetCalls, 0);
  } finally {
    (Shop as any).updateOne = originalShopUpdateOne;
    (ShopItem as any).create = originalShopItemCreate;
    (ShopItem as any).findOneAndUpdate = originalShopItemUpdate;
    shopItemsRepository.findById = originalFindById;
    shopItemsService.get = originalExternalGet;
  }
});

test("faction orders snapshot MongoDB items and recalculate ingredients from local recipes", async () => {
  const childProcess = require("node:child_process") as Record<string, unknown>;
  const originalExecFile = childProcess.execFile;
  let externalProcessCalls = 0;
  childProcess.execFile = (...args: unknown[]) => {
    externalProcessCalls += 1;
    const callback = args.at(-1);
    if (typeof callback === "function") callback(new Error("External process blocked by test"));
  };

  try {
    const recipesService = await import("./paxdei.recipes.service");
    const factionsModule = await import("../factions/factions.service");
    const factionsRepositoryModule = await import("../factions/factions.repository");
    const originalGetFaction = factionsModule.factionsService.get;
    const originalFindById = paxDeiItemsRepository.findById;
    const originalGetRecipe = recipesService.getRecipeForItem;
    const originalCreate = factionsRepositoryModule.ordersRepository.create;
    const originalReserveSequenceNumber = factionsRepositoryModule.ordersRepository.reserveSequenceNumber;
    const originalFetch = globalThis.fetch;
    let savedOrder: Record<string, unknown> | undefined;
    let externalFetchCalls = 0;

    factionsModule.factionsService.get = async () => ({
      factionId: "guilde-des-artisans",
      enabled: true,
    } as never);
    paxDeiItemsRepository.findById = async (itemId) =>
      itemId === "sword"
        ? ({ itemId, name: "Épée Mongo", imageUrl: "https://cdn.example/sword.png" } as never)
        : null;
    globalThis.fetch = (async () => {
      externalFetchCalls += 1;
      throw new Error("External HTTP blocked by test");
    }) as typeof fetch;
    recipesService.getRecipeForItem = async () => ({
      recipeId: "recipe_sword",
      name: "Épée Mongo",
      url: "local://recipe_sword",
      ingredients: [{ itemId: "iron", name: "Fer", quantity: 3 }],
      ingredientStatus: "AVAILABLE",
    });
    factionsRepositoryModule.ordersRepository.reserveSequenceNumber = async () => 1;
    factionsRepositoryModule.ordersRepository.create = async (data) => {
      savedOrder = data as unknown as Record<string, unknown>;
      return data as never;
    };

    try {
      await factionsModule.factionsService.createOrder(
        { id: "member-1", role: "MEMBER" } as never,
        "guilde-des-artisans",
        {
          kind: "CRAFT",
          items: [{ itemId: "sword", name: "Faux nom client", quantity: 2, kind: "PAXDEI_ITEM" }],
          recipeIngredients: [{ name: "Faux ingrédient client", quantity: 999 }],
        } as never,
      );
      assert.equal((savedOrder?.items as Array<{ name: string }>)[0].name, "Épée Mongo");
      assert.deepEqual(savedOrder?.recipeIngredients, [
        { itemId: "iron", name: "Fer", quantity: 6 },
      ]);
      assert.equal(savedOrder?.sequenceNumber, 1);

      recipesService.getRecipeForItem = async () => {
        throw new recipesService.RecipeLookupError(
          "NOT_FOUND",
          "Recette indisponible dans le catalogue local MongoDB.",
        );
      };
      savedOrder = undefined;
      await assert.rejects(
        () => factionsModule.factionsService.createOrder(
          { id: "member-1", role: "MEMBER" } as never,
          "guilde-des-artisans",
          {
            kind: "CRAFT",
            items: [{ itemId: "sword", name: "Épée", quantity: 1, kind: "PAXDEI_ITEM" }],
          } as never,
        ),
        /catalogue local MongoDB/,
      );
      assert.equal(savedOrder, undefined);
      assert.equal(externalProcessCalls, 0);
      assert.equal(externalFetchCalls, 0);
    } finally {
      factionsModule.factionsService.get = originalGetFaction;
      paxDeiItemsRepository.findById = originalFindById;
      recipesService.getRecipeForItem = originalGetRecipe;
      factionsRepositoryModule.ordersRepository.reserveSequenceNumber = originalReserveSequenceNumber;
      factionsRepositoryModule.ordersRepository.create = originalCreate;
      globalThis.fetch = originalFetch;
    }
  } finally {
    childProcess.execFile = originalExecFile;
  }
});
