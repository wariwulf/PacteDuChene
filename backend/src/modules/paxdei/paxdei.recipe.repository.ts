import { PaxDeiRecipe } from "./paxdei.recipe.model";
import { PaxDeiRecipeData } from "./paxdei.catalog.types";

export class PaxDeiRecipeRepository {
  async upsertMany(rows: PaxDeiRecipeData[]) {
    const isValid = (row: PaxDeiRecipeData) =>
      Boolean(row.recipeId?.trim() && row.name?.trim() && row.resultItemId?.trim()) &&
      Array.isArray(row.ingredients) &&
      row.ingredients.every((ingredient) =>
        Boolean(ingredient.name?.trim()) &&
        Number.isSafeInteger(ingredient.quantity) &&
        ingredient.quantity > 0,
      );
    const validRows = rows.filter(isValid);
    const rejectedRows = rows
      .filter((row) => !isValid(row))
      .map((row) => ({ recipeId: row.recipeId || "(vide)", reason: "Champs requis ou ingrédients invalides" }));
    if (!validRows.length) return { saved: 0, errors: 0, rejectedRows };

    try {
      const result = await PaxDeiRecipe.bulkWrite(
        validRows.map((row) => ({
          updateOne: {
            filter: { recipeId: row.recipeId },
            update: { $set: row },
            upsert: true,
          },
        })),
        { ordered: false },
      );
      return { saved: result.upsertedCount + result.modifiedCount, errors: 0, rejectedRows };
    } catch (error) {
      // Unordered bulk writes may have applied a subset before reporting an
      // error; preserve that fact for the sync report and never delete rows.
      const writeError = error as {
        result?: { getUpsertedIds?: () => unknown[]; nModified?: number };
        writeErrors?: unknown[];
      };
      const partial =
        (writeError.result?.getUpsertedIds?.().length ?? 0) +
        (writeError.result?.nModified ?? 0);
      return {
        saved: partial,
        errors: Math.max(1, writeError.writeErrors?.length ?? 0),
        rejectedRows,
      };
    }
  }

  async findByResultItemId(itemId: string) {
    const normalized = itemId.replace(/^item_/i, "");
    return PaxDeiRecipe.find({
      resultItemId: { $in: [normalized, `item_${normalized}`] },
    })
      .sort({ name: 1 })
      .lean();
  }

  /**
   * Recherche directe par identifiant de recette.
   *
   * Important :
   * certaines anciennes recettes peuvent avoir un resultItemId
   * incorrect alors que leur recipeId et leurs ingrédients sont bons.
   */
  async findByRecipeId(recipeId: string) {
    const normalized = recipeId.startsWith("recipe_")
      ? recipeId.slice("recipe_".length).replace(/^item_/i, "")
      : recipeId.replace(/^item_/i, "");
    return PaxDeiRecipe.findOne({
      recipeId: { $in: [`recipe_${normalized}`, `recipe_item_${normalized}`] },
    }).lean();
  }

  async count() {
    return PaxDeiRecipe.countDocuments();
  }

  async countExistingRecipeIds(recipeIds: string[]) {
    if (!recipeIds.length) return 0;
    return PaxDeiRecipe.countDocuments({ recipeId: { $in: recipeIds } });
  }
}

export const paxDeiRecipeRepository = new PaxDeiRecipeRepository();
