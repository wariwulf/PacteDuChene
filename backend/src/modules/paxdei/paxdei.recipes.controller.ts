import type { Response } from "express";
import type { AuthenticatedRequest } from "../../middleware/auth.middleware";
import { getRecipeForItem, RecipeLookupError } from "./paxdei.recipes.service";

export async function getRecipe(req: AuthenticatedRequest, res: Response) {
  try {
    const itemId = String(req.params.itemId ?? "").trim();
    const recipe = await getRecipeForItem(itemId);
    return res.json({ success: true, data: { recipe } });
  } catch (error) {
    const status = error instanceof RecipeLookupError
      ? error.reason === "NOT_FOUND" ? 404
        : error.reason === "INVALID_RECIPE" ? 422
          : 502
      : 500;
    return res.status(status).json({
      success: false,
      code: error instanceof RecipeLookupError ? error.reason : "RECIPE_LOOKUP_FAILED",
      message: error instanceof Error ? error.message : "Impossible de récupérer la recette Pax Dei.",
    });
  }
}
