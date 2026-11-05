import type { Response } from "express";
import type { AuthenticatedRequest } from "../../middleware/auth.middleware";
import { paxDeiDataSyncService } from "./paxdei.data-sync.service";
import { paxDeiRecipeRepository } from "./paxdei.recipe.repository";
import { paxDeiResourceRepository } from "./paxdei.resource.repository";
import { paxDeiFactionCatalogRepository } from "./paxdei.faction-catalog.repository";
import { paxDeiItemsRepository } from "./paxdei.items.repository";

export async function sync(_req: AuthenticatedRequest, res: Response) {
  try {
    const result = await paxDeiDataSyncService.syncFull();
    return res.json({ success: true, data: result });
  } catch (error) {
    console.error("Pax Dei full sync:", error);
    return res.status(502).json({
      success: false,
      message:
        error instanceof Error
          ? error.message
          : "Synchronisation Pax Dei impossible.",
    });
  }
}

export async function syncRecipes(req: AuthenticatedRequest, res: Response) {
  const recipeIds = req.body?.recipeIds;
  if (!Array.isArray(recipeIds) || recipeIds.some((id: unknown) => typeof id !== "string")) {
    return res.status(400).json({ success: false, message: "recipeIds doit être une liste de chaînes." });
  }
  try {
    const result = await paxDeiDataSyncService.syncRecipesByIds(recipeIds);
    return res.json({ success: true, data: result });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Synchronisation ciblée impossible.";
    const status = message.startsWith("La synchronisation ciblée") ? 400 : 502;
    return res.status(status).json({ success: false, message });
  }
}

export async function status(_req: AuthenticatedRequest, res: Response) {
  const [items, recipes, resources, factionCatalog] = await Promise.all([
    paxDeiItemsRepository.count(),
    paxDeiRecipeRepository.count(),
    paxDeiResourceRepository.count(),
    paxDeiFactionCatalogRepository.count(),
  ]);

  return res.json({
    success: true,
    data: { items, recipes, resources, factionCatalog },
  });
}
