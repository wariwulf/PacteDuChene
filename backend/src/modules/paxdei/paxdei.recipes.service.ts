import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { paxDeiRecipeRepository } from "./paxdei.recipe.repository";
import { parseRecipe } from "./paxdei.data-sync.service";

const execFileAsync = promisify(execFile);
const BASE = "https://paxdei.gaming.tools/fr/recipes/";
const MAX_BUFFER = 12 * 1024 * 1024;

export type RecipeLookupFailure = "NOT_FOUND" | "UPSTREAM_UNAVAILABLE" | "INVALID_RECIPE";

export class RecipeLookupError extends Error {
  constructor(public readonly reason: RecipeLookupFailure, message: string) {
    super(message);
    this.name = "RecipeLookupError";
  }
}

async function fetchHtml(url: string): Promise<string> {
  const command = process.platform === "win32" ? "curl.exe" : "curl";
  const args = [
    "-L", "-sS", "--compressed", "-A", "PacteDuChene/1.0",
    "-H", "Accept: text/html,application/xhtml+xml", "--max-time", "20",
    "-w", "\n__PACTE_HTTP_STATUS__:%{http_code}", url,
  ];

  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(command, args, {
      maxBuffer: MAX_BUFFER,
      windowsHide: true,
    }));
  } catch (error) {
    throw new RecipeLookupError(
      "UPSTREAM_UNAVAILABLE",
      `Gaming.Tools indisponible via ${command}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const marker = "__PACTE_HTTP_STATUS__:";
  const index = stdout.lastIndexOf(marker);
  const status = index >= 0
    ? Number.parseInt(stdout.slice(index + marker.length).trim(), 10)
    : NaN;
  const html = index >= 0 ? stdout.slice(0, index).trim() : "";

  if (status === 404) {
    throw new RecipeLookupError("NOT_FOUND", "Recette absente de Gaming.Tools.");
  }
  if (!Number.isFinite(status) || status < 200 || status >= 300) {
    throw new RecipeLookupError("UPSTREAM_UNAVAILABLE", `Gaming.Tools a répondu HTTP ${status || "inconnu"}.`);
  }
  if (!html || /<title>\s*Just a moment/i.test(html) || /cf-chl-/i.test(html) || /cloudflare/i.test(html)) {
    throw new RecipeLookupError("UPSTREAM_UNAVAILABLE", "Gaming.Tools a renvoyé une réponse vide ou un challenge Cloudflare.");
  }
  return html;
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

function mapStoredRecipe(storedRecipe: any): PaxDeiRecipe {
  const ingredients = Array.isArray(storedRecipe.ingredients)
    ? storedRecipe.ingredients.map((ingredient: any) => ({
        itemId: ingredient.itemId || undefined,
        name: ingredient.name,
        quantity: ingredient.quantity,
        imageUrl: ingredient.imageUrl || undefined,
      }))
    : [];
  return {
    recipeId: storedRecipe.recipeId,
    name: storedRecipe.name,
    url: storedRecipe.sourceUrl,
    ingredients,
    ingredientStatus: ingredients.length ? "AVAILABLE" : "EMPTY",
  };
}

function parseRemoteRecipe(html: string, itemId: string, recipeId: string, url: string): PaxDeiRecipe {
  try {
    const parsed = parseRecipe(html, recipeId);
    if (parsed.resultItemId !== itemId) {
      throw new Error("Le résultat de la page ne correspond pas à l’objet demandé.");
    }
    return {
      recipeId,
      name: parsed.name,
      url,
      ingredients: parsed.ingredients,
      ingredientStatus: parsed.ingredients.length ? "AVAILABLE" : "EMPTY",
    };
  } catch (error) {
    if (error instanceof RecipeLookupError) throw error;
    throw new RecipeLookupError("INVALID_RECIPE", error instanceof Error ? error.message : String(error));
  }
}

export async function getRecipeForItem(itemId: string): Promise<PaxDeiRecipe> {
  const safeId = String(itemId || "").trim().replace(/^item_/i, "");
  if (!safeId) throw new RecipeLookupError("NOT_FOUND", "Identifiant d’objet vide.");

  const isUsableStoredRecipe = (recipe: any) =>
    recipe && Array.isArray(recipe.ingredients) &&
    recipe.ingredients.every((ingredient: any) =>
      Boolean(ingredient.name?.trim()) && Number.isSafeInteger(ingredient.quantity) && ingredient.quantity > 0,
    ) && (recipe.ingredients.length > 0 || recipe.metadata?.validationVersion === 2);
  const storedRecipes = await paxDeiRecipeRepository.findByResultItemId(safeId);
  const storedRecipe = storedRecipes.find(isUsableStoredRecipe);
  if (storedRecipe) return mapStoredRecipe(storedRecipe);

  const recipeId = `recipe_${safeId}`;
  const recipeById = await paxDeiRecipeRepository.findByRecipeId(recipeId);
  if (isUsableStoredRecipe(recipeById)) return mapStoredRecipe(recipeById);

  const url = `${BASE}${encodeURIComponent(recipeId)}`;
  try {
    return parseRemoteRecipe(await fetchHtml(url), safeId, recipeId, url);
  } catch (error) {
    if (error instanceof RecipeLookupError) throw error;
    throw new RecipeLookupError("UPSTREAM_UNAVAILABLE", error instanceof Error ? error.message : String(error));
  }
}
