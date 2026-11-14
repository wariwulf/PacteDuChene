import type { PaxDeiRecipeData } from "./paxdei.catalog.types";
import { paxDeiRecipeRepository } from "./paxdei.recipe.repository";

export type RecipeLookupFailure = "NOT_FOUND" | "UPSTREAM_UNAVAILABLE" | "INVALID_RECIPE";

export class RecipeLookupError extends Error {
  constructor(public readonly reason: RecipeLookupFailure, message: string) {
    super(message);
    this.name = "RecipeLookupError";
  }
}

export interface PaxDeiRecipeIngredient {
  itemId?: string;
  name: string;
  quantity: number;
  imageUrl?: string;
}

export interface PaxDeiRecipe {
  recipeId: string;
  name: string;
  url: string;
  ingredients: PaxDeiRecipeIngredient[];
  ingredientStatus: "AVAILABLE" | "EMPTY";
}

function isUsableStoredRecipe(
  recipe: PaxDeiRecipeData | null | undefined,
): recipe is PaxDeiRecipeData {
  return Boolean(
    recipe &&
      recipe.recipeId?.trim() &&
      recipe.name?.trim() &&
      Array.isArray(recipe.ingredients) &&
      recipe.ingredients.every(
        (ingredient) =>
          Boolean(ingredient.name?.trim()) &&
          Number.isSafeInteger(ingredient.quantity) &&
          ingredient.quantity > 0,
      ) &&
      (recipe.ingredients.length > 0 ||
        recipe.metadata?.validationVersion === 2),
  );
}

function mapStoredRecipe(storedRecipe: PaxDeiRecipeData): PaxDeiRecipe {
  const ingredients = storedRecipe.ingredients.map((ingredient) => ({
    itemId: ingredient.itemId || undefined,
    name: ingredient.name,
    quantity: ingredient.quantity,
    imageUrl: ingredient.imageUrl || undefined,
  }));

  return {
    recipeId: storedRecipe.recipeId,
    name: storedRecipe.name,
    url: storedRecipe.sourceUrl,
    ingredients,
    ingredientStatus: ingredients.length ? "AVAILABLE" : "EMPTY",
  };
}

export async function getRecipeForItem(itemId: string): Promise<PaxDeiRecipe> {
  const safeId = String(itemId || "").trim().replace(/^item_/i, "");
  if (!safeId) {
    throw new RecipeLookupError("NOT_FOUND", "Identifiant d’objet vide.");
  }

  const resultRecipes = await paxDeiRecipeRepository.findByResultItemId(safeId);
  const storedByResult = resultRecipes.find(isUsableStoredRecipe);
  if (storedByResult) return mapStoredRecipe(storedByResult);

  const recipeId = `recipe_${safeId}`;
  const recipeById = await paxDeiRecipeRepository.findByRecipeId(recipeId);
  if (isUsableStoredRecipe(recipeById)) return mapStoredRecipe(recipeById);

  if (resultRecipes.length > 0 || recipeById) {
    throw new RecipeLookupError(
      "INVALID_RECIPE",
      `La recette de « ${safeId} » existe dans MongoDB, mais elle est inutilisable.`,
    );
  }

  throw new RecipeLookupError(
    "NOT_FOUND",
    `Recette de « ${safeId} » indisponible dans le catalogue local MongoDB.`,
  );
}
