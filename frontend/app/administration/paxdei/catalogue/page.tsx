"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { resolvePaxDeiImageUrl } from "@/lib/paxdei-media";
import {
  addPaxDeiFactionCatalogItem,
  excludePaxDeiFactionCatalogItem,
  getPaxDeiFactionCatalog,
  getPaxDeiDetailsSyncStatus,
  recheckIncompletePaxDeiDetailsSync,
  reinstatePaxDeiFactionCatalogItem,
  removePaxDeiFactionCatalogItem,
  resumePaxDeiDetailsSync,
  retryFailedPaxDeiDetailsSync,
  searchPaxDeiItems,
  startPaxDeiDetailsSync,
  stopPaxDeiDetailsSync,
  syncPaxDeiItemDetails,
  syncPaxDeiItems,
  type PaxDeiDetailsSyncStatus,
  type PaxDeiCatalogEntry,
  type PaxDeiFactionId,
  type PaxDeiItem,
} from "@/services/paxdei.service";

const FACTIONS: Array<{
  id: PaxDeiFactionId;
  name: string;
  icon: string;
  description: string;
}> = [
  {
    id: "domaine-du-chene",
    name: "Domaine du Chêne",
    icon: "🌳",
    description: "Ressources, récolte et approvisionnement.",
  },
  {
    id: "guilde-des-artisans",
    name: "Guilde des Artisans",
    icon: "⚒️",
    description: "Objets fabriqués et résultats de recettes.",
  },
  {
    id: "confrerie-de-lepee",
    name: "Confrérie de l'Épée",
    icon: "⚔️",
    description: "Butin, reliques et objets récupérés.",
  },
];

function reasonLabel(reason: PaxDeiCatalogEntry["reason"]) {
  switch (reason) {
    case "RESOURCE_DROP": return "Automatique · ressource";
    case "RECIPE_RESULT": return "Automatique · recette";
    case "FACTION_RELIC": return "Automatique · relique";
    case "MANUAL": return "Manuel";
    case "MANUAL_EXCLUSION": return "🚫 Exclusion manuelle";
  }
}

export default function PaxDeiCatalogAdminPage() {
  const [factionId, setFactionId] = useState<PaxDeiFactionId>("domaine-du-chene");
  const [catalog, setCatalog] = useState<PaxDeiCatalogEntry[]>([]);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PaxDeiItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [searching, setSearching] = useState(false);
  const [searchMode, setSearchMode] = useState<"ALL" | "UNAFFILIATED">("ALL");
  const [allCatalogIds, setAllCatalogIds] = useState<Set<string>>(new Set());
  const [factionMenuOpen, setFactionMenuOpen] = useState(false);
  const [busyItemId, setBusyItemId] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [detailsStatus, setDetailsStatus] = useState<PaxDeiDetailsSyncStatus | null>(null);
  const [detailsBusy, setDetailsBusy] = useState(false);
  const [catalogSyncing, setCatalogSyncing] = useState(false);
  const [detailsError, setDetailsError] = useState("");
  const [delaySeconds, setDelaySeconds] = useState(2);
  const [detailsSyncingItemIds, setDetailsSyncingItemIds] = useState<Set<string>>(new Set());
  const [detailsSyncFeedback, setDetailsSyncFeedback] = useState<Record<string, { type: "success" | "info" | "error"; text: string }>>({});
  const detailsSyncInFlight = useRef(new Set<string>());

  const refreshDetailsStatus = useCallback(async () => {
    try {
      setDetailsStatus(await getPaxDeiDetailsSyncStatus());
    } catch (e) {
      setDetailsError(e instanceof Error ? e.message : "État de synchronisation indisponible.");
    }
  }, []);

  useEffect(() => {
    void refreshDetailsStatus();
    const timer = window.setInterval(() => void refreshDetailsStatus(), 3000);
    return () => window.clearInterval(timer);
  }, [refreshDetailsStatus]);

  async function runCatalogSync() {
    if (!window.confirm("Cette action contacte Gaming.Tools et actualise le catalogue Pax Dei. Continuer ?")) return;
    try {
      setCatalogSyncing(true);
      setError("");
      const count = await syncPaxDeiItems();
      setMessage(`Catalogue actualisé : ${count} objet(s).`);
      await Promise.all([loadCatalog(), refreshDetailsStatus()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Synchronisation du catalogue impossible.");
    } finally {
      setCatalogSyncing(false);
    }
  }

  async function runDetailsAction(action: "start" | "stop" | "resume" | "retry" | "recheck") {
    if (action === "start" && !window.confirm("Cette synchronisation globale contacte Gaming.Tools objet par objet et écrit les métadonnées enrichies dans MongoDB. Elle peut durer longtemps. Continuer ?")) return;
    try {
      setDetailsBusy(true);
      setDetailsError("");
      if (action === "start") await startPaxDeiDetailsSync(delaySeconds * 1000);
      if (action === "stop") await stopPaxDeiDetailsSync();
      if (action === "resume") await resumePaxDeiDetailsSync();
      if (action === "retry") await retryFailedPaxDeiDetailsSync();
      if (action === "recheck") await recheckIncompletePaxDeiDetailsSync();
      await refreshDetailsStatus();
    } catch (e) {
      setDetailsError(e instanceof Error ? e.message : "Opération de synchronisation impossible.");
      await refreshDetailsStatus();
    } finally {
      setDetailsBusy(false);
    }
  }

  async function loadCatalog() {
    try {
      setLoading(true);
      setError("");

      const [currentCatalog, ...otherCatalogs] = await Promise.all([
        getPaxDeiFactionCatalog(factionId),
        ...FACTIONS
          .filter((faction) => faction.id !== factionId)
          .map((faction) => getPaxDeiFactionCatalog(faction.id)),
      ]);

      setCatalog(currentCatalog);

      const ids = new Set<string>();
      for (const entry of currentCatalog) {
        if (
          entry.reason !== "MANUAL_EXCLUSION" &&
          entry.enabled !== false
        ) {
          ids.add(entry.itemId);
        }
      }

      for (const otherCatalog of otherCatalogs) {
        for (const entry of otherCatalog) {
          if (
            entry.reason !== "MANUAL_EXCLUSION" &&
            entry.enabled !== false
          ) {
            ids.add(entry.itemId);
          }
        }
      }
      setAllCatalogIds(ids);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Impossible de charger les catalogues.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadCatalog();
  }, [factionId]);

  useEffect(() => {
    setResults([]);

    if (searchMode === "UNAFFILIATED") {
      void search();
    }
  }, [searchMode]);

  const catalogIds = useMemo(
    () => new Set(catalog.filter((entry) => entry.reason !== "MANUAL_EXCLUSION" && entry.enabled !== false).map((entry) => entry.itemId)),
    [catalog],
  );

  async function search() {
    const value = query.trim();

    if (!value && searchMode !== "UNAFFILIATED") {
      setResults([]);
      return;
    }

    try {
      setSearching(true);
      setError("");

      const found = await searchPaxDeiItems(
        value,
        searchMode === "UNAFFILIATED" ? 1000 : 30,
      );

      setResults(
        searchMode === "UNAFFILIATED"
          ? found.filter((item) => !allCatalogIds.has(item.itemId))
          : found,
      );
    } catch (e) {
      setResults([]);
      setError(e instanceof Error ? e.message : "Recherche impossible.");
    } finally {
      setSearching(false);
    }
  }

  async function addItem(item: PaxDeiItem) {
    try {
      setBusyItemId(item.itemId);
      setError("");
      await addPaxDeiFactionCatalogItem(factionId, item.itemId);
      setMessage(`« ${item.name} » a été ajouté au catalogue.`);
      await loadCatalog();
      setResults([]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Ajout impossible.");
    } finally {
      setBusyItemId("");
    }
  }

  async function excludeItem(entry: PaxDeiCatalogEntry) {
    if (entry.reason === "MANUAL" || entry.reason === "MANUAL_EXCLUSION") return;

    try {
      setBusyItemId(entry.itemId);
      setError("");
      await excludePaxDeiFactionCatalogItem(factionId, entry.itemId);
      setMessage(`« ${entry.item?.name ?? entry.itemId} » a été exclu du catalogue.`);
      await loadCatalog();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Exclusion impossible.");
    } finally {
      setBusyItemId("");
    }
  }

  async function reinstateItem(entry: PaxDeiCatalogEntry) {
    if (entry.reason !== "MANUAL_EXCLUSION") return;

    try {
      setBusyItemId(entry.itemId);
      setError("");
      await reinstatePaxDeiFactionCatalogItem(factionId, entry.itemId);
      setMessage(`« ${entry.item?.name ?? entry.itemId} » a été réintégré au catalogue.`);
      await loadCatalog();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Réintégration impossible.");
    } finally {
      setBusyItemId("");
    }
  }

  async function removeItem(entry: PaxDeiCatalogEntry) {
    if (entry.reason !== "MANUAL") {
      setError("Une association automatique ne peut pas être supprimée ici. Elle est gérée par la synchronisation Pax Dei.");
      return;
    }

    try {
      setBusyItemId(entry.itemId);
      setError("");
      await removePaxDeiFactionCatalogItem(factionId, entry.itemId);
      setMessage(`« ${entry.item?.name ?? entry.itemId} » a été retiré du catalogue.`);
      await loadCatalog();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Suppression impossible.");
    } finally {
      setBusyItemId("");
    }
  }

  async function syncItemDetails(entry: PaxDeiCatalogEntry) {
    const itemId = entry.itemId;
    if (detailsSyncInFlight.current.has(itemId)) return;

    detailsSyncInFlight.current.add(itemId);
    setDetailsSyncingItemIds((current) => new Set(current).add(itemId));
    setDetailsSyncFeedback((current) => {
      const next = { ...current };
      delete next[itemId];
      return next;
    });

    try {
      const item = await syncPaxDeiItemDetails(itemId);
      setCatalog((current) => current.map((catalogEntry) => catalogEntry.itemId === itemId
        ? {
            ...catalogEntry,
            item: {
              itemId: item.itemId,
              name: item.name,
              names: item.names,
              imageUrl: item.imageUrl,
              externalUrl: item.externalUrl,
            },
          }
        : catalogEntry));

      const descriptionAvailable = typeof item.metadata?.description === "string" && Boolean(item.metadata.description.trim());
      const tierValue = item.metadata?.tier;
      const tier = typeof tierValue === "number"
        ? tierValue
        : typeof tierValue === "string" && /^[1-5]$/.test(tierValue)
          ? Number(tierValue)
          : Number.NaN;
      const tierAvailable = Number.isInteger(tier) && tier >= 1 && tier <= 5;

      if (item.metadata?.detailSyncStatus === "NO_DATA" || (!descriptionAvailable && !tierAvailable)) {
        setDetailsSyncFeedback((current) => ({
          ...current,
          [itemId]: { type: "info", text: "Synchronisation terminée, mais Gaming.Tools n’a fourni ni description ni tier." },
        }));
      } else if (!descriptionAvailable || !tierAvailable) {
        setDetailsSyncFeedback((current) => ({
          ...current,
          [itemId]: { type: "info", text: "Détails actualisés partiellement : certaines informations sont absentes." },
        }));
      } else {
        setDetailsSyncFeedback((current) => ({
          ...current,
          [itemId]: { type: "success", text: "Détails synchronisés avec succès." },
        }));
      }
    } catch (e) {
      setDetailsSyncFeedback((current) => ({
        ...current,
        [itemId]: { type: "error", text: e instanceof Error ? e.message : "Erreur HTTP lors de la synchronisation des détails." },
      }));
    } finally {
      detailsSyncInFlight.current.delete(itemId);
      setDetailsSyncingItemIds((current) => {
        const next = new Set(current);
        next.delete(itemId);
        return next;
      });
    }
  }

  const selectedFaction = FACTIONS.find((faction) => faction.id === factionId)!;

  return (
    <main className="min-h-screen bg-[#071a11] px-6 py-10 text-white">
      <div className="mx-auto max-w-7xl">
        <div className="mb-8">
          <p className="text-sm font-semibold uppercase tracking-[0.2em] text-emerald-400">
            Administration · Pax Dei
          </p>
          <h1 className="mt-2 text-3xl font-bold text-amber-200">
            Catalogues des factions
          </h1>
          <p className="mt-2 max-w-3xl text-emerald-200/80">
            Choisissez les objets que chaque faction peut proposer dans les commandes.
            Les associations ajoutées ici sont manuelles et sont conservées lors des synchronisations.
          </p>
        </div>

        {error && (
          <div className="mb-5 rounded-xl border border-red-900/70 bg-red-950/30 p-4 text-sm text-red-200">
            {error}
          </div>
        )}

        {message && (
          <div className="mb-5 rounded-xl border border-emerald-800 bg-emerald-950/40 p-4 text-sm text-emerald-200">
            {message}
          </div>
        )}

        <div className="grid gap-6 lg:grid-cols-[280px_1fr]">
          <aside className="rounded-2xl border border-emerald-900/70 bg-[#071a11]/90 p-4">
            <h2 className="mb-3 px-2 text-sm font-semibold uppercase tracking-wider text-emerald-400">
              Faction
            </h2>

            <div className="relative">
              <button
                type="button"
                aria-haspopup="listbox"
                aria-expanded={factionMenuOpen}
                onClick={() => setFactionMenuOpen((open) => !open)}
                className="flex w-full items-center justify-between gap-3 rounded-xl border border-emerald-800 bg-[#06150d] p-4 text-left transition hover:border-amber-600"
              >
                <span className="flex min-w-0 items-center gap-3">
                  <span className="text-2xl">{selectedFaction.icon}</span>
                  <span className="min-w-0">
                    <span className="block truncate font-semibold text-emerald-100">
                      {selectedFaction.name}
                    </span>
                    <span className="mt-1 block text-xs text-emerald-300/70">
                      {selectedFaction.description}
                    </span>
                  </span>
                </span>
                <span
                  className={`shrink-0 text-emerald-300 transition ${
                    factionMenuOpen ? "rotate-180" : ""
                  }`}
                >
                  ▾
                </span>
              </button>

              {factionMenuOpen && (
                <div
                  role="listbox"
                  className="absolute left-0 right-0 z-50 mt-2 max-h-72 overflow-y-auto rounded-xl border border-emerald-700 !bg-[#06150d] p-1 shadow-2xl shadow-black/80"
                >
                  {FACTIONS.map((faction) => (
                    <button
                      key={faction.id}
                      type="button"
                      role="option"
                      aria-selected={faction.id === factionId}
                      onClick={() => {
                        setFactionId(faction.id);
                        setResults([]);
                        setMessage("");
                        setFactionMenuOpen(false);
                      }}
                      className={`w-full rounded-lg p-3 text-left transition ${
                        faction.id === factionId
                          ? "bg-amber-950/40 text-amber-100"
                          : "text-emerald-100 hover:bg-emerald-950/60"
                      }`}
                    >
                      <div className="flex items-center gap-3">
                        <span className="text-xl">{faction.icon}</span>
                        <span className="min-w-0">
                          <span className="block font-semibold">{faction.name}</span>
                          <span className="mt-1 block text-xs text-emerald-300/70">
                            {faction.description}
                          </span>
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <p className="mt-3 px-1 text-xs leading-5 text-emerald-400/70">
              Sélectionnez une faction pour gérer son catalogue.
            </p>
          </aside>

          <section className="space-y-6">
            <div className="rounded-2xl border border-amber-800/70 bg-[#071a11]/90 p-6">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <h2 className="text-xl font-bold text-amber-200">Synchronisation des données Pax Dei</h2>
                  <p className="mt-1 text-sm text-emerald-200/75">
                    Catalogue général et détails enrichis sont deux opérations séparées.
                  </p>
                </div>
                <button type="button" onClick={() => void runCatalogSync()} disabled={catalogSyncing || detailsBusy || detailsStatus?.job.status === "RUNNING"} className="rounded-lg bg-amber-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
                  {catalogSyncing ? "Synchronisation du catalogue…" : "Synchroniser le catalogue"}
                </button>
              </div>

              <div className="mt-5 rounded-xl border border-emerald-900 bg-[#06150d] p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="font-semibold text-emerald-100">Détails des objets</h3>
                    <p className="mt-1 text-xs text-emerald-300/70">État : {detailsStatus?.job.status ?? "Chargement…"}{detailsStatus?.job.currentItemId ? ` · ${detailsStatus.job.currentItemId}` : ""}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="text-xs text-emerald-200" htmlFor="details-delay">Pause (secondes)</label>
                    <input id="details-delay" type="number" min={1} max={30} value={delaySeconds} onChange={(event) => setDelaySeconds(Math.min(30, Math.max(1, Number(event.target.value) || 1)))} className="w-16 rounded border border-emerald-800 bg-[#071a11] px-2 py-1 text-sm" />
                    {detailsStatus?.job.status === "RUNNING" ? (
                      <button type="button" onClick={() => void runDetailsAction("stop")} disabled={detailsBusy} className="rounded-lg border border-red-700 px-3 py-2 text-sm text-red-200 disabled:opacity-50">Interrompre</button>
                    ) : detailsStatus?.job.status === "PAUSED" ? (
                      <button type="button" onClick={() => void runDetailsAction("resume")} disabled={detailsBusy || !detailsStatus.job.pending || Boolean(detailsStatus.job.resumeAfter && Date.parse(detailsStatus.job.resumeAfter) > Date.now())} className="rounded-lg bg-emerald-700 px-3 py-2 text-sm font-semibold disabled:opacity-50">Reprendre les objets restants</button>
                    ) : (
                      <button type="button" onClick={() => void runDetailsAction("start")} disabled={detailsBusy || catalogSyncing} className="rounded-lg bg-emerald-700 px-3 py-2 text-sm font-semibold disabled:opacity-50">Démarrer la synchronisation</button>
                    )}
                    <button type="button" onClick={() => void runDetailsAction("retry")} disabled={detailsBusy || detailsStatus?.job.status === "RUNNING" || !detailsStatus?.job.failedItemIds.length || Boolean(detailsStatus?.job.resumeAfter && Date.parse(detailsStatus.job.resumeAfter) > Date.now())} className="rounded-lg border border-amber-700 px-3 py-2 text-sm text-amber-200 disabled:opacity-50">Relancer les échecs ({detailsStatus?.job.failedItemIds.length ?? 0})</button>
                    <button type="button" onClick={() => void runDetailsAction("recheck")} disabled={detailsBusy || detailsStatus?.job.status === "RUNNING" || !detailsStatus?.catalogue.recheckableItems || Boolean(detailsStatus?.job.resumeAfter && Date.parse(detailsStatus.job.resumeAfter) > Date.now())} className="rounded-lg border border-sky-700 px-3 py-2 text-sm text-sky-200 disabled:opacity-50">Revérifier NO_DATA / PARTIAL ({detailsStatus?.catalogue.recheckableItems ?? 0})</button>
                  </div>
                </div>
                <p className="mt-3 rounded-lg bg-amber-950/40 p-3 text-xs leading-5 text-amber-100/90">
                  Une synchronisation des détails contacte Gaming.Tools objet par objet et met à jour les métadonnées du catalogue MongoDB. La concurrence est limitée à 1 et le délai est configurable. Les objets sans détails fournis sont signalés comme partiels; les erreurs HTTP 403/429 mettent la tâche en pause.
                </p>
                {detailsError && <p role="alert" className="mt-3 text-sm text-red-300">{detailsError}</p>}
                {detailsStatus && (
                  <>
                    <div className="mt-4 grid gap-2 text-sm text-emerald-100 sm:grid-cols-2 lg:grid-cols-5">
                      <span>Total : {detailsStatus.catalogue.totalItems}</span>
                      <span>Avec description : {detailsStatus.catalogue.withDescription}</span>
                      <span>Sans description : {detailsStatus.catalogue.withoutDescription}</span>
                      <span>Avec tier : {detailsStatus.catalogue.withTier}</span>
                      <span>Sans tier : {detailsStatus.catalogue.withoutTier}</span>
                      <span>NO_DATA / PARTIAL à revérifier : {detailsStatus.catalogue.recheckableItems}</span>
                    </div>
                    <div className="mt-4 flex flex-wrap gap-x-5 gap-y-1 text-xs text-emerald-200/80">
                      <span>Traités : {detailsStatus.job.processed}/{detailsStatus.job.total}</span>
                      <span>Complets : {detailsStatus.job.succeeded}</span>
                      <span>Partiels / données absentes : {detailsStatus.job.partial}</span>
                      <span>Échecs : {detailsStatus.job.failed}</span>
                      <span>En attente : {detailsStatus.job.pending}</span>
                    </div>
                    <div className="mt-2 h-2 overflow-hidden rounded-full bg-emerald-950" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={detailsStatus.job.total ? Math.round(detailsStatus.job.processed / detailsStatus.job.total * 100) : 0}>
                      <div className="h-full bg-emerald-500 transition-all" style={{ width: `${detailsStatus.job.total ? Math.round(detailsStatus.job.processed / detailsStatus.job.total * 100) : 0}%` }} />
                    </div>
                    <p className="mt-1 text-right text-xs text-emerald-300/70">{detailsStatus.job.total ? Math.round(detailsStatus.job.processed / detailsStatus.job.total * 100) : 0}%</p>
                    {detailsStatus.job.lastError && <p className="mt-2 text-xs text-amber-200">Dernier événement : {detailsStatus.job.lastError}</p>}
                    {detailsStatus.job.resumeAfter && Date.parse(detailsStatus.job.resumeAfter) > Date.now() && <p className="mt-1 text-xs text-amber-200">Pause anti-limitation active jusqu'à {new Date(detailsStatus.job.resumeAfter).toLocaleTimeString("fr-FR")}.</p>}
                    {!!detailsStatus.job.failedItemIds.length && <p className="mt-2 break-all text-xs text-red-200">Objets en échec : {detailsStatus.job.failedItemIds.slice(0, 12).join(", ")}{detailsStatus.job.failedItemIds.length > 12 ? `, … (${detailsStatus.job.failedItemIds.length} au total)` : ""}</p>}
                  </>
                )}
              </div>
            </div>

            <div className="rounded-2xl border border-emerald-900/70 bg-[#071a11]/90 p-6">
              <div className="flex flex-wrap items-end justify-between gap-4">
                <div>
                  <h2 className="text-2xl font-bold text-amber-200">
                    {selectedFaction.icon} {selectedFaction.name}
                  </h2>
                  <p className="mt-1 text-sm text-emerald-300/70">
                    {catalog.length} association{catalog.length > 1 ? "s" : ""}
                  </p>
                </div>
              </div>

              <div className="mt-6">
                <label className="text-sm font-semibold text-emerald-100">
                  Ajouter un objet Pax Dei
                </label>
                <div className="mt-3 grid gap-3 sm:grid-cols-[220px_1fr]">
                  <select
                    value={searchMode}
                    onChange={(event) =>
                      setSearchMode(event.target.value as "ALL" | "UNAFFILIATED")
                    }
                    className="rounded-lg border border-emerald-800 bg-[#06150d] px-3 py-2 text-sm text-white outline-none focus:border-amber-600"
                  >
                    <option value="ALL">Tous les objets</option>
                    <option value="UNAFFILIATED">Objets non affiliés</option>
                  </select>

                  <div className="flex gap-2">
                    <input
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          void search();
                        }
                      }}
                      placeholder={
                        searchMode === "UNAFFILIATED"
                          ? "Filtrer les objets non affiliés…"
                          : "Ex. gneiss, lingot d'acier, épée…"
                      }
                      className="min-w-0 flex-1 rounded-lg border border-emerald-800 bg-[#06150d] px-3 py-2 text-white outline-none focus:border-amber-600"
                    />
                    <button
                      type="button"
                      onClick={() => void search()}
                      disabled={searching || (searchMode !== "UNAFFILIATED" && !query.trim())}
                      className="rounded-lg bg-amber-700 px-5 py-2 font-semibold text-white disabled:opacity-50"
                    >
                      {searching ? "Recherche…" : "Rechercher"}
                    </button>
                  </div>
                </div>

                <p className="mt-2 text-xs text-emerald-400/70">
                  {searchMode === "UNAFFILIATED"
                    ? "Tous les objets non affiliés sont affichés. Utilisez la recherche pour affiner la liste."
                    : `Recherche dans les objets Pax Dei disponibles. Les objets déjà présents dans ${selectedFaction.name} sont signalés.`}
                </p>

                {!!results.length && (
                  <div className="mt-3 max-h-80 overflow-y-auto rounded-xl border border-emerald-800 bg-[#06150d]">
                    {results.map((item) => {
                      const already = catalogIds.has(item.itemId);
                      return (
                        <div
                          key={item.itemId}
                          className="flex items-center gap-3 border-b border-emerald-900/60 p-3 last:border-b-0"
                        >
                          {item.imageUrl ? (
                            <img
                              src={resolvePaxDeiImageUrl(item.imageUrl)}
                              alt=""
                              className="h-10 w-10 rounded-lg object-contain"
                            />
                          ) : (
                            <div className="h-10 w-10 rounded-lg bg-emerald-950" />
                          )}
                          <div className="min-w-0 flex-1">
                            <p className="font-semibold text-emerald-100">{item.name}</p>
                            <p className="truncate text-xs text-emerald-500">{item.itemId}</p>
                          </div>
                          {already ? (
                            <span className="rounded-lg bg-emerald-950 px-3 py-2 text-xs text-emerald-300">
                              Déjà présent
                            </span>
                          ) : (
                            <button
                              type="button"
                              onClick={() => void addItem(item)}
                              disabled={busyItemId === item.itemId}
                              className="rounded-lg bg-emerald-700 px-3 py-2 text-sm font-semibold text-white disabled:opacity-50"
                            >
                              {busyItemId === item.itemId ? "Ajout…" : "Ajouter"}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {!searching && (query.trim() || searchMode === "UNAFFILIATED") && !results.length && (
                  <p className="mt-3 rounded-lg border border-emerald-900/70 bg-emerald-950/20 p-3 text-sm text-emerald-300/80">
                    Aucun objet correspondant dans ce mode de recherche.
                  </p>
                )}
              </div>
            </div>

            <div className="rounded-2xl border border-emerald-900/70 bg-[#071a11]/90">
              <div className="border-b border-emerald-900 px-6 py-4">
                <h2 className="font-bold text-emerald-100">Objets du catalogue</h2>
                <p className="mt-1 text-xs text-emerald-400/70">
                  Les objets automatiques sont pilotés par la synchronisation. Les objets manuels peuvent être retirés ici.
                </p>
              </div>

              {loading ? (
                <div className="p-8 text-center text-emerald-300">Chargement…</div>
              ) : !catalog.length ? (
                <div className="p-8 text-center text-emerald-300">
                  Aucun objet dans ce catalogue.
                </div>
              ) : (
                <div className="max-h-[60vh] overflow-y-auto divide-y divide-emerald-900/60">
                  {catalog.map((entry) => (
                    <div key={entry._id} className="flex items-center gap-4 p-4">
                      {entry.item?.imageUrl ? (
                        <img
                          src={resolvePaxDeiImageUrl(entry.item.imageUrl)}
                          alt=""
                          className="h-12 w-12 rounded-lg object-contain"
                        />
                      ) : (
                        <div className="h-12 w-12 rounded-lg bg-emerald-950" />
                      )}

                      <div className="min-w-0 flex-1">
                        <p className="font-semibold text-emerald-100">
                          {entry.item?.name ?? entry.itemId}
                        </p>
                        <p className="truncate text-xs text-emerald-500">{entry.itemId}</p>
                        {entry.reason === "MANUAL_EXCLUSION" && (
                          <p className="mt-1 text-xs text-red-300/80">
                            Ne sera pas réactivé par la synchronisation.
                          </p>
                        )}
                        {detailsSyncFeedback[entry.itemId] && (
                          <p
                            role={detailsSyncFeedback[entry.itemId].type === "error" ? "alert" : "status"}
                            className={`mt-1 text-xs ${detailsSyncFeedback[entry.itemId].type === "error" ? "text-red-300" : detailsSyncFeedback[entry.itemId].type === "success" ? "text-emerald-300" : "text-amber-200"}`}
                          >
                            {detailsSyncFeedback[entry.itemId].text}
                          </p>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() => void syncItemDetails(entry)}
                        disabled={detailsSyncingItemIds.has(entry.itemId)}
                        className="rounded-lg border border-sky-900/70 px-3 py-2 text-xs text-sky-200 hover:bg-sky-950/30 disabled:opacity-50"
                      >
                        {detailsSyncingItemIds.has(entry.itemId) ? "Synchronisation…" : "Synchroniser les détails"}
                      </button>

                      <span
                        className={`hidden rounded-lg px-3 py-1 text-xs md:inline-block ${
                          entry.reason === "MANUAL"
                            ? "bg-amber-950/50 text-amber-300"
                            : entry.reason === "MANUAL_EXCLUSION"
                              ? "bg-red-950/60 text-red-300"
                              : "bg-emerald-950 text-emerald-300"
                        }`}
                      >
                        {reasonLabel(entry.reason)}
                      </span>

                      {entry.reason === "MANUAL_EXCLUSION" && (
                        <button
                          type="button"
                          onClick={() => void reinstateItem(entry)}
                          disabled={busyItemId === entry.itemId}
                          className="rounded-lg border border-emerald-800 px-3 py-2 text-sm text-emerald-300 hover:bg-emerald-950/40 disabled:opacity-50"
                        >
                          {busyItemId === entry.itemId ? "Réintégration…" : "Réintégrer"}
                        </button>
                      )}

                      {entry.reason !== "MANUAL" && entry.reason !== "MANUAL_EXCLUSION" && (
                        <button
                          type="button"
                          onClick={() => void excludeItem(entry)}
                          disabled={busyItemId === entry.itemId}
                          className="rounded-lg border border-red-900/70 px-3 py-2 text-sm text-red-300 hover:bg-red-950/30 disabled:opacity-50"
                        >
                          {busyItemId === entry.itemId ? "Exclusion…" : "Exclure"}
                        </button>
                      )}

                      {entry.reason === "MANUAL" && (
                        <button
                          type="button"
                          onClick={() => void removeItem(entry)}
                          disabled={busyItemId === entry.itemId}
                          className="rounded-lg border border-red-900/70 px-3 py-2 text-sm text-red-300 hover:bg-red-950/30 disabled:opacity-50"
                        >
                          Retirer
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </main>
  );
}
