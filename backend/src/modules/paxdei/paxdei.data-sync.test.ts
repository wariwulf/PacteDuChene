import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { aggregateRecipeIngredients } from "../factions/factions.service";
import { isManualCatalogReason } from "./paxdei.faction-catalog.repository";
import { mapConcurrent, parseCurlOutput, parseRecipe, validateHttpHtml } from "./paxdei.data-sync.service";

const fixture = readFileSync(join(process.cwd(), "recipe-test.html"), "utf8");

test("rejects non-success HTTP and Cloudflare responses from curl", () => {
  assert.throws(() => validateHttpHtml("<html>forbidden</html>", 403, "https://example.test/r", "curl"), /HTTP 403/);
  assert.throws(() => validateHttpHtml("<html><title>Just a moment...</title></html>", 200, "https://example.test/r", "curl"), /Cloudflare/);
  assert.throws(() => parseCurlOutput("<html>forbidden</html>\n__PACTE_HTTP_STATUS__:403", "https://example.test/r"), /HTTP 403/);
  assert.equal(parseCurlOutput("<html>recipe</html>\n__PACTE_HTTP_STATUS__:200", "https://example.test/r"), "<html>recipe</html>");
});

test("parses a real captured Gaming.Tools page and normalizes result IDs", () => {
  const recipe = parseRecipe(fixture, "recipe_wieldable_spear_2h_0_t4_uncommon");
  assert.equal(recipe.resultItemId, "wieldable_spear_2h_0_t4_uncommon");
  assert.equal(recipe.ingredients.length, 5);
  assert.ok(recipe.ingredients.every((ingredient) => Number.isSafeInteger(ingredient.quantity) && ingredient.quantity > 0));
  assert.equal(recipe.metadata?.validationVersion, 2);
});

test("rejects challenge pages and pages whose canonical identity differs from the requested recipe", () => {
  assert.throws(() => parseRecipe("<html><title>Just a moment</title></html>", "recipe_x"), /invalide/);
  const mismatched = fixture.replaceAll("recipe_wieldable_spear_2h_0_t4_uncommon", "recipe_other");
  assert.throws(() => parseRecipe(mismatched, "recipe_wieldable_spear_2h_0_t4_uncommon"), /Identité de page/);
});

test("accepts a source-linked transformation result whose ID differs from recipeId", () => {
  const html = recipeFixture("recipe_item_material_steel_bar", "materials/item_material_steel_bar", ["Steel Ingot"]);
  const recipe = parseRecipe(html, "recipe_item_material_steel_bar");
  assert.equal(recipe.resultItemId, "material_steel_bar");
  assert.equal(recipe.ingredients[0].name, "Steel Ingot");
});

test("accepts unlock and building results with distinct source-linked IDs", () => {
  const unlock = parseRecipe(recipeFixture("recipe_crafter_cooking_hearth_2", "items/unlock_crafter_cooking_hearth_2", []), "recipe_crafter_cooking_hearth_2");
  assert.equal(unlock.resultItemId, "unlock_crafter_cooking_hearth_2");
  const building = parseRecipe(recipeFixture("recipe_building_piece_small_extension_corner_stone", "materials/raw_material_rock_limestone", ["Limestone"]), "recipe_building_piece_small_extension_corner_stone");
  assert.equal(building.resultItemId, "raw_material_rock_limestone");
});

test("covers both priority recipe IDs using deterministic HTML fixtures", () => {
  const greatswordId = "recipe_wieldable_sword_2h_0_t4_uncommon";
  const greatsword = parseRecipe(recipeFixture(greatswordId, `weapons/${greatswordId.slice("recipe_".length)}`, ["Tattered Locket", "Steel Sword Blade", "Fine Sword Hilt", "Steel Bar"], ["12", "1", "1", "4"]), greatswordId);
  assert.equal(greatsword.resultItemId, "wieldable_sword_2h_0_t4_uncommon");
  assert.deepEqual(greatsword.ingredients.map((entry) => entry.quantity), [12, 1, 1, 4]);

  const gauntletsId = "recipe_wearable_metal_hands_pilgrim_0_t2_common";
  const gauntlets = parseRecipe(recipeFixture(gauntletsId, `armor/${gauntletsId.slice("recipe_".length)}`, ["Iron Wire", "Coarse Linen Cloth"], ["40", "2"]), gauntletsId);
  assert.equal(gauntlets.resultItemId, "wearable_metal_hands_pilgrim_0_t2_common");
  assert.deepEqual(gauntlets.ingredients.map((entry) => entry.quantity), [40, 2]);
});

test("rejects a creates section with no result link and rejects invalid ingredient quantities", () => {
  const noResult = recipeFixture("recipe_no_result", "", []);
  assert.throws(() => parseRecipe(noResult, "recipe_no_result"), /Résultat/);
  const invalidQuantity = recipeFixture("recipe_bad_quantity", "materials/item_result", ["Steel Ingot"], "0");
  assert.throws(() => parseRecipe(invalidQuantity, "recipe_bad_quantity"), /Quantité/);
});

test("accepts a verified recipe with an explicitly empty ingredient section", () => {
  const html = `<html><head><meta property="og:title" content="Pax Dei Test Recipe"><meta property="og:url" content="https://paxdei.gaming.tools/fr/recipes/recipe_test_item"></head><body><table><tr><td>Creates</td></tr><tr><td colspan="2"><a href="/fr/weapons/test_item">Test item</a></td></tr><tr><td>Requirements</td></tr><tr><td>Crafted At</td></tr></table></body></html>`;
  const recipe = parseRecipe(html, "recipe_test_item");
  assert.equal(recipe.resultItemId, "test_item");
  assert.deepEqual(recipe.ingredients, []);
});

test("aggregates shared ingredients using requested item quantities", () => {
  const items = [
    { itemId: "sword", name: "Sword", quantity: 2, kind: "PAXDEI_ITEM" as const },
    { itemId: "axe", name: "Axe", quantity: 3, kind: "PAXDEI_ITEM" as const },
  ];
  const result = aggregateRecipeIngredients([
    { item: items[0], ingredients: [{ itemId: "iron", name: "Iron", quantity: 4 }] },
    { item: items[1], ingredients: [{ itemId: "iron", name: "Iron", quantity: 2 }, { name: "Wood", quantity: 1 }] },
  ]);
  assert.deepEqual(result.map(({ name, quantity }) => [name, quantity]), [["Iron", 14], ["Wood", 3]]);
});

test("continues a concurrent batch after one page fails", async () => {
  const result = await mapConcurrent([1, 2, 3], async (value) => {
    if (value === 2) throw new Error("simulated individual failure");
    return value * 10;
  });
  assert.deepEqual(result, [10, 30]);
});

test("keeps manual catalog additions and exclusions outside automatic sync rows", () => {
  assert.equal(isManualCatalogReason("MANUAL"), true);
  assert.equal(isManualCatalogReason("MANUAL_EXCLUSION"), true);
  assert.equal(isManualCatalogReason("RECIPE_RESULT"), false);
});

function recipeFixture(recipeId: string, resultPath: string, ingredients: string[], quantity: string | string[] = "2") {
  const result = resultPath ? `<tr><td colspan="2"><a href="/fr/${resultPath}">Product result</a></td></tr>` : `<tr><td colspan="2">No linked result</td></tr>`;
  const rows = ingredients.map((name, index) => `<tr><td><a href="/fr/materials/item_ingredient_${index}">${name}</a></td><td>${Array.isArray(quantity) ? quantity[index] : quantity}</td></tr>`).join("");
  return `<html><head><meta property="og:title" content="Fixture Recipe"><meta property="og:url" content="https://paxdei.gaming.tools/fr/recipes/${recipeId}"></head><body><table><tr><td>Creates</td></tr>${result}<tr><td>Requirements</td></tr>${rows}<tr><td>Crafted At</td></tr></table></body></html>`;
}
