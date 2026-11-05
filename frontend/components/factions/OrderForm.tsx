"use client";

import { useMemo, useState } from "react";
import {
  createFactionOrder,
  type Faction,
  type OrderItem,
  type OrderKind,
  type OrderVisibility,
} from "@/services/factions.service";
import {
  getPaxDeiRecipe,
  searchPaxDeiItems,
  type PaxDeiItem,
  type PaxDeiRecipe,
} from "@/services/paxdei.service";

const FACTION_IMAGES: Record<string, string> = {
  "domaine-du-chene": "/images/pacte/faction-domaine.png",
  "guilde-des-artisans": "/images/pacte/faction-artisans.png",
  "confrerie-de-lepee": "/images/pacte/faction-confrerie.png",
};

const FACTION_THEMES: Record<
  string,
  {
    accent: string;
    border: string;
    selected: string;
    imageBorder: string;
  }
> = {
  "domaine-du-chene": {
    accent: "text-emerald-300",
    border: "border-emerald-800/70",
    selected: "border-emerald-500/80 bg-emerald-950/25",
    imageBorder: "border-emerald-800/70",
  },
  "guilde-des-artisans": {
    accent: "text-sky-300",
    border: "border-sky-800/70",
    selected: "border-sky-500/80 bg-sky-950/25",
    imageBorder: "border-sky-800/70",
  },
  "confrerie-de-lepee": {
    accent: "text-red-300",
    border: "border-red-900/70",
    selected: "border-red-500/80 bg-red-950/20",
    imageBorder: "border-red-900/70",
  },
};

function itemImageUrl(item: { imageUrl?: string } | null): string {
  if (!item) return "";

  const raw = item.imageUrl || "";
  if (!raw) return "";

  if (/^https?:\/\//i.test(raw)) {
    return raw;
  }

  if (raw.startsWith("/")) {
    return `https://cdn-hosted.gaming.tools/paxdei${raw}`;
  }

  return raw;
}

export default function OrderForm({
  faction,
  kind,
  clan = false,
  onCreated,
}: {
  faction: Faction;
  kind: OrderKind;
  clan?: boolean;
  onCreated: (orderId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PaxDeiItem[]>([]);

  // Nouveau système : plusieurs objets dans une même commande.
  const [items, setItems] = useState<OrderItem[]>([]);

  // Une recette par objet.
  const [recipes, setRecipes] = useState<
    Record<string, PaxDeiRecipe | null | undefined>
  >({});

  const [loadingRecipes, setLoadingRecipes] = useState<
    Record<string, boolean>
  >({});
  const [recipeErrors, setRecipeErrors] = useState<Record<string, string>>({});

  const [message, setMessage] = useState("");
  const [title, setTitle] = useState("");

  const [visibility, setVisibility] =
    useState<OrderVisibility>("PUBLIC");

  const [busy, setBusy] = useState(false);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState("");

  const factionImage = FACTION_IMAGES[faction.factionId];

  const theme =
    FACTION_THEMES[faction.factionId] ??
    FACTION_THEMES["domaine-du-chene"];

  /**
   * Agrège les ingrédients de toutes les recettes.
   *
   * Exemple :
   *
   * Épée x2
   * Hache x1
   *
   * Si les deux recettes utilisent du fer :
   *
   * Fer = recette épée × 2 + recette hache × 1
   */
  const recipeIngredients = useMemo(() => {
    const totals = new Map<
      string,
      {
        itemId?: string;
        name: string;
        quantity: number;
        imageUrl?: string;
      }
    >();

    for (const orderItem of items) {
      const recipe = recipes[orderItem.itemId];

      if (!recipe) {
        continue;
      }

      for (const ingredient of recipe.ingredients) {
        const key = ingredient.itemId
          ? `item:${ingredient.itemId}`
          : `name:${ingredient.name.trim().toLocaleLowerCase()}`;

        const quantity =
          ingredient.quantity * orderItem.quantity;

        const existing = totals.get(key);

        if (existing) {
          existing.quantity += quantity;
        } else {
          totals.set(key, {
            itemId: ingredient.itemId,
            name: ingredient.name,
            quantity,
            imageUrl: ingredient.imageUrl,
          });
        }
      }
    }

    return [...totals.values()];
  }, [items, recipes]);

  const recipesReady = items.every((item) => Boolean(recipes[item.itemId]));
  const recipesLoading = Object.values(loadingRecipes).some(Boolean);

  /**
   * Recherche d'objets Pax Dei.
   */
  async function search() {
    const value = query.trim();

    if (!value) {
      setResults([]);
      return;
    }

    try {
      setSearching(true);
      setError("");

      const found = await searchPaxDeiItems(
        value,
        12,
        faction.factionId,
      );

      setResults(found);
    } catch (e) {
      setResults([]);

      setError(
        e instanceof Error
          ? e.message
          : "Recherche impossible.",
      );
    } finally {
      setSearching(false);
    }
  }

  /**
   * Ajoute un objet à la commande.
   *
   * Si l'objet est déjà présent :
   * quantité +1.
   *
   * Sinon :
   * création d'une nouvelle ligne.
   */
  async function addItem(selected: PaxDeiItem) {
    setError("");
    setResults([]);
    setQuery("");

    const existing = items.find(
      (orderItem) =>
        orderItem.itemId === selected.itemId,
    );

    if (existing) {
      setItems((current) =>
        current.map((orderItem) =>
          orderItem.itemId === selected.itemId
            ? {
                ...orderItem,
                quantity: orderItem.quantity + 1,
              }
            : orderItem,
        ),
      );
    } else {
      const newItem: OrderItem = {
        itemId: selected.itemId,
        name: selected.name,
        imageUrl: selected.imageUrl,
        externalUrl: selected.externalUrl,
        quantity: 1,
        kind: "PAXDEI_ITEM",
      };

      setItems((current) => [
        ...current,
        newItem,
      ]);
    }

    /**
     * Les recettes ne sont nécessaires que
     * pour les commandes de fabrication.
     */
    if (
      kind === "CRAFT" &&
      recipes[selected.itemId] === undefined
    ) {
      setLoadingRecipes((current) => ({
        ...current,
        [selected.itemId]: true,
      }));

      try {
        const recipe = await getPaxDeiRecipe(
          selected.itemId,
        );

        setRecipes((current) => ({
          ...current,
          [selected.itemId]: recipe,
        }));
        setRecipeErrors((current) => {
          const next = { ...current };
          delete next[selected.itemId];
          return next;
        });
      } catch (error) {
        setRecipes((current) => ({
          ...current,
          [selected.itemId]: null,
        }));
        setRecipeErrors((current) => ({
          ...current,
          [selected.itemId]: error instanceof Error ? error.message : "Erreur de récupération de la recette.",
        }));
      } finally {
        setLoadingRecipes((current) => ({
          ...current,
          [selected.itemId]: false,
        }));
      }
    }
  }

  /**
   * Modifie la quantité d'un objet.
   */
  function updateQuantity(
    itemId: string,
    quantity: number,
  ) {
    const safeQuantity = Math.max(
      1,
      Math.floor(quantity) || 1,
    );

    setItems((current) =>
      current.map((orderItem) =>
        orderItem.itemId === itemId
          ? {
              ...orderItem,
              quantity: safeQuantity,
            }
          : orderItem,
      ),
    );
  }

  /**
   * Supprime un objet du panier.
   */
  function removeItem(itemId: string) {
    setItems((current) =>
      current.filter(
        (item) => item.itemId !== itemId,
      ),
    );

    setRecipes((current) => {
      const next = { ...current };
      delete next[itemId];
      return next;
    });

    setLoadingRecipes((current) => {
      const next = { ...current };
      delete next[itemId];
      return next;
    });

    setRecipeErrors((current) => {
      const next = { ...current };
      delete next[itemId];
      return next;
    });
  }

  /**
   * Création de la commande.
   */
  async function submit(
    e: React.FormEvent<HTMLFormElement>,
  ) {
    e.preventDefault();

    if (items.length === 0) {
      setError(
        "Ajoutez au moins un objet à la commande.",
      );
      return;
    }

    if (kind === "CRAFT") {
      if (recipesLoading) {
        setError("Attendez la fin de la vérification des recettes.");
        return;
      }
      if (!recipesReady) {
        setError("Une ou plusieurs recettes sont indisponibles. La commande de fabrication n’a pas été envoyée.");
        return;
      }
    }

    try {
      setBusy(true);
      setError("");

      const defaultTitle =
        items.length === 1
          ? `${items[0].quantity} × ${items[0].name}`
          : `Commande de ${items.length} objets`;

      const order = await createFactionOrder(
        faction.factionId,
        {
          kind: clan ? "CLAN" : kind,
          visibility,
          title:
            title.trim() || defaultTitle,
          message:
            message.trim() || undefined,
          items,
          recipeIngredients,
        },
      );

      onCreated(order.orderId);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "Création de la commande impossible.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={submit}
      className="rounded-2xl border border-emerald-900/80 bg-[#071a11] p-5 sm:p-6"
    >
      {/* EN-TÊTE */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-amber-500">
            Nouvelle commande
          </p>

          <h2 className="mt-1 text-2xl font-bold text-amber-200">
            {faction.name}
          </h2>

          <p className="mt-1 text-sm text-emerald-300/70">
            {faction.description}
          </p>
        </div>

        {factionImage && (
          <div
            className={`flex h-20 w-20 shrink-0 items-center justify-center overflow-hidden rounded-xl border ${theme.imageBorder} bg-[#06150d]`}
          >
            <img
              src={factionImage}
              alt=""
              className="h-16 w-16 object-contain"
            />
          </div>
        )}
      </div>

      {/* RECHERCHE */}
      <div className="mt-6">
        <label
          htmlFor="paxdei-order-search"
          className="text-sm font-semibold text-emerald-100"
        >
          Ajouter un objet
        </label>

        <div className="mt-2 flex gap-2">
          <input
            id="paxdei-order-search"
            value={query}
            onChange={(e) =>
              setQuery(e.target.value)
            }
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void search();
              }
            }}
            placeholder="Rechercher un objet..."
            className="min-w-0 flex-1 border border-emerald-800 bg-[#06150d] px-3 py-2.5 text-sm text-white outline-none placeholder:text-emerald-700 focus:border-amber-600"
          />

          <button
            type="button"
            onClick={() => void search()}
            disabled={
              searching || !query.trim()
            }
            className="shrink-0 border border-amber-700/70 bg-amber-700 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-amber-600 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {searching
              ? "..."
              : "Rechercher"}
          </button>
        </div>

        {/* RÉSULTATS */}
        {results.length > 0 && (
          <div className="mt-2 border border-emerald-800 bg-[#06150d]">
            {results.map((result) => (
              <button
                key={result.itemId}
                type="button"
                onClick={() =>
                  void addItem(result)
                }
                className="flex w-full items-center gap-3 border-b border-emerald-900/70 px-3 py-3 text-left last:border-b-0 hover:bg-emerald-950/30"
              >
                {itemImageUrl(result) ? (
                  <img
                    src={itemImageUrl(result)}
                    alt=""
                    className="h-10 w-10 shrink-0 object-contain"
                  />
                ) : (
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center border border-emerald-900 text-emerald-700">
                    ◇
                  </span>
                )}

                <span className="min-w-0">
                  <span className="block truncate text-sm font-semibold text-emerald-50">
                    {result.name}
                  </span>

                  <span className="text-xs text-emerald-500">
                    {result.itemId}
                  </span>
                </span>
              </button>
            ))}
          </div>
        )}

        {/* PANIER */}
        {items.length > 0 && (
          <div className="mt-4">
            <div className="flex items-center justify-between gap-3">
              <p className="text-sm font-semibold text-emerald-100">
                Objets de la commande
              </p>

              <span className="text-xs text-emerald-500">
                {items.length} objet
                {items.length > 1 ? "s" : ""}
              </span>
            </div>

            <div className="mt-2 space-y-2">
              {items.map((orderItem) => {
                const recipe =
                  recipes[orderItem.itemId];

                const recipeLoading =
                  loadingRecipes[
                    orderItem.itemId
                  ];

                return (
                  <div
                    key={orderItem.itemId}
                    className={`flex flex-wrap items-center gap-3 border bg-[#06150d] p-3 ${theme.border}`}
                  >
                    {itemImageUrl(
                      orderItem,
                    ) ? (
                      <img
                        src={itemImageUrl(
                          orderItem,
                        )}
                        alt=""
                        className="h-12 w-12 shrink-0 object-contain"
                      />
                    ) : (
                      <span className="flex h-12 w-12 shrink-0 items-center justify-center border border-emerald-900 text-emerald-700">
                        ◇
                      </span>
                    )}

                    <div className="min-w-0 flex-1">
                      <p className="font-semibold text-emerald-50">
                        {orderItem.name}
                      </p>

                      {kind === "CRAFT" && (
                        <p className="mt-1 text-xs text-emerald-500">
                          {recipeLoading
                            ? "Recherche de la recette..."
                            : recipe?.ingredientStatus === "EMPTY"
                              ? "Recette vérifiée sans ingrédient"
                              : recipe
                                ? `${recipe.ingredients.length} ingrédient${recipe.ingredients.length > 1 ? "s" : ""}`
                                : `Recette indisponible${recipeErrors[orderItem.itemId] ? ` : ${recipeErrors[orderItem.itemId]}` : ""}`}
                        </p>
                      )}
                    </div>

                    {/* QUANTITÉ */}
                    <label className="flex shrink-0 items-center gap-2 text-xs text-emerald-400">
                      Qté

                      <input
                        type="number"
                        min={1}
                        step={1}
                        value={
                          orderItem.quantity
                        }
                        onChange={(e) =>
                          updateQuantity(
                            orderItem.itemId,
                            Number(
                              e.target.value,
                            ),
                          )
                        }
                        className="w-20 border border-emerald-800 bg-[#071a11] px-2 py-2 text-center text-white outline-none focus:border-amber-600"
                      />
                    </label>

                    {/* SUPPRESSION */}
                    <button
                      type="button"
                      onClick={() =>
                        removeItem(
                          orderItem.itemId,
                        )
                      }
                      className="border border-red-900/70 px-3 py-2 text-xs font-semibold text-red-300 hover:bg-red-950/20"
                    >
                      Retirer
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* INGRÉDIENTS AGRÉGÉS */}
        {kind === "CRAFT" &&
          items.length > 0 && (
            <div className="mt-4 border border-amber-900/50 bg-amber-950/10 p-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-[0.16em] text-amber-500">
                    Fabrication
                  </p>

                  <p
                    className={`mt-1 text-sm font-semibold ${theme.accent}`}
                  >
                    Ingrédients nécessaires
                  </p>
                </div>
              </div>

              {recipeIngredients.length > 0 ? (
                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                  {recipeIngredients.map(
                    (ingredient, index) => (
                      <div
                        key={`${
                          ingredient.itemId ??
                          ingredient.name
                        }-${index}`}
                        className="flex items-center justify-between gap-3 border border-amber-900/30 bg-[#06150d] px-3 py-2.5"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          {itemImageUrl(
                            ingredient,
                          ) && (
                            <img
                              src={itemImageUrl(
                                ingredient,
                              )}
                              alt=""
                              className="h-8 w-8 shrink-0 object-contain"
                            />
                          )}

                          <span className="truncate text-sm text-amber-100">
                            {ingredient.name}
                          </span>
                        </div>

                        <span className="ml-3 shrink-0 text-sm font-bold text-amber-300">
                          ×{" "}
                          {ingredient.quantity}
                        </span>
                      </div>
                    ),
                  )}
                </div>
              ) : (
                <p className="mt-3 text-sm text-amber-200/80">
                  {recipesLoading
                    ? "Recherche des recettes..."
                    : !recipesReady
                      ? "Au moins une recette n’a pas pu être vérifiée. Réessayez avant de commander."
                      : "Les recettes vérifiées ne comportent aucun ingrédient."}
                </p>
              )}
            </div>
          )}
      </div>

      {/* TITRE */}
      <div className="mt-5">
        <label
          htmlFor="paxdei-order-title"
          className="text-sm font-semibold text-emerald-100"
        >
          Titre
        </label>

        <input
          id="paxdei-order-title"
          value={title}
          onChange={(e) =>
            setTitle(e.target.value)
          }
          placeholder="Ex. Approvisionnement en lingots"
          className="mt-2 w-full border border-emerald-800 bg-[#06150d] px-3 py-2.5 text-sm text-white outline-none placeholder:text-emerald-700 focus:border-amber-600"
        />
      </div>

      {/* MESSAGE */}
      <div className="mt-5">
        <label
          htmlFor="paxdei-order-message"
          className="text-sm font-semibold text-emerald-100"
        >
          Précisions
        </label>

        <textarea
          id="paxdei-order-message"
          value={message}
          onChange={(e) =>
            setMessage(e.target.value)
          }
          rows={4}
          className="mt-2 w-full resize-y border border-emerald-800 bg-[#06150d] px-3 py-2.5 text-sm text-white outline-none placeholder:text-emerald-700 focus:border-amber-600"
        />
      </div>

      {/* VISIBILITÉ */}
      <label className="mt-5 flex items-center gap-2 text-sm text-emerald-300">
        <input
          type="checkbox"
          checked={
            visibility === "PRIVATE"
          }
          onChange={(e) =>
            setVisibility(
              e.target.checked
                ? "PRIVATE"
                : "PUBLIC",
            )
          }
        />

        Commande privée

        <span className="text-xs text-emerald-500">
          (demandeur + chef + propriétaire)
        </span>
      </label>

      {/* ERREUR */}
      {error && (
        <div className="mt-4 border border-red-900/70 bg-red-950/15 px-4 py-3 text-sm text-red-200">
          {error}
        </div>
      )}

      {/* ENVOI */}
      <button
        type="submit"
        disabled={busy || items.length === 0 || (kind === "CRAFT" && (!recipesReady || recipesLoading))}
        className="mt-5 border border-amber-700/70 bg-amber-700 px-5 py-3 text-sm font-semibold text-white transition hover:bg-amber-600 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {busy
          ? "Création..."
          : "Passer la commande"}
      </button>
    </form>
  );
}
