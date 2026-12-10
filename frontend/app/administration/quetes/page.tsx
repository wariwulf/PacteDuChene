"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  archiveQuest,
  deleteQuest,
  getDeletedQuests,
  getPendingQuestDeletions,
  getQuests,
  getSuspendedQuests,
  reactivateQuest,
  restoreQuest,
  suspendQuest,
} from "@/services/quests.service";
import QuestDifficulty from "@/components/admin/quests/QuestDifficulty";
import type { QuestCategory, QuestDefinition } from "@/types/quests.types";
import type { PendingQuestDeletion } from "@/services/quests.service";

const QUEST_CATEGORY_LABELS: Record<QuestCategory, string> = {
  MAIN: "Quête principale",
  SECONDARY: "Quête secondaire",
  BROTHERHOOD: "Quête de la Confrérie",
  GUILD: "Quête de la Guilde",
  DOMAIN: "Quête du Domaine",
};

function formatDeletedAt(value?: string | Date | null) {
  if (!value) return "Date inconnue";

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Date inconnue";

  return new Intl.DateTimeFormat("fr-FR", {
    day: "2-digit",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export default function AdministrationQuetesPage() {
  const [quests, setQuests] = useState<QuestDefinition[]>([]);
  const [deletedQuests, setDeletedQuests] = useState<QuestDefinition[]>([]);
  const [suspendedQuests, setSuspendedQuests] = useState<QuestDefinition[]>([]);
  const [pendingDeletions, setPendingDeletions] = useState<PendingQuestDeletion[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingDeleted, setLoadingDeleted] = useState(true);
  const [error, setError] = useState("");
  const [deleteNotice, setDeleteNotice] = useState("");
  const [questToDelete, setQuestToDelete] = useState<QuestDefinition | null>(null);
  const [questToSuspend, setQuestToSuspend] = useState<QuestDefinition | null>(null);
  const [questToRestore, setQuestToRestore] = useState<QuestDefinition | null>(null);
  const [actionLoading, setActionLoading] = useState(false);

  async function loadQuests() {
    try {
      setLoading(true);
      setError("");
      setQuests(await getQuests());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Impossible de charger les quêtes.");
    } finally {
      setLoading(false);
    }
  }

  async function loadDeletedQuests() {
    try {
      setLoadingDeleted(true);
      setDeletedQuests(await getDeletedQuests());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Impossible de charger les quêtes supprimées.");
    } finally {
      setLoadingDeleted(false);
    }
  }

  async function loadSuspendedQuests() {
    try {
      setSuspendedQuests(await getSuspendedQuests());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Impossible de charger les quêtes suspendues.");
    }
  }

  async function loadPendingDeletions() {
    try {
      setPendingDeletions(await getPendingQuestDeletions());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Impossible de charger les suppressions à reprendre.");
    }
  }

  useEffect(() => {
    void Promise.all([loadQuests(), loadDeletedQuests(), loadSuspendedQuests(), loadPendingDeletions()]);
  }, []);

  async function confirmDelete() {
    if (!questToDelete) return;

    try {
      setActionLoading(true);
      setError("");
      setDeleteNotice("");
      const result = await deleteQuest(questToDelete.questId);
      setDeleteNotice(result.message ?? "Quête supprimée définitivement.");
      setQuestToDelete(null);
      await Promise.all([loadQuests(), loadDeletedQuests(), loadSuspendedQuests(), loadPendingDeletions()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Impossible de supprimer la quête.");
      await loadPendingDeletions();
    } finally {
      setActionLoading(false);
    }
  }

  async function confirmArchive(quest: QuestDefinition) {
    if (!window.confirm(`Archiver la quête « ${quest.name} » ? Elle pourra être restaurée depuis les archives.`)) return;

    try {
      setActionLoading(true);
      setError("");
      await archiveQuest(quest.questId);
      await Promise.all([loadQuests(), loadDeletedQuests(), loadSuspendedQuests(), loadPendingDeletions()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Impossible d'archiver la quête.");
    } finally {
      setActionLoading(false);
    }
  }

  async function confirmRestore() {
    if (!questToRestore) return;

    try {
      setActionLoading(true);
      setError("");
      await restoreQuest(questToRestore.questId);
      setQuestToRestore(null);
      await Promise.all([loadQuests(), loadDeletedQuests(), loadSuspendedQuests(), loadPendingDeletions()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Impossible de restaurer la quête.");
    } finally {
      setActionLoading(false);
    }
  }

  async function confirmSuspend() {
    if (!questToSuspend) return;
    try {
      setActionLoading(true);
      setError("");
      setDeleteNotice("");
      const result = await suspendQuest(questToSuspend.questId);
      setDeleteNotice(result.message ?? "Quête suspendue. Progressions et preuves effacées, récompenses conservées.");
      setQuestToSuspend(null);
      await Promise.all([loadQuests(), loadSuspendedQuests(), loadPendingDeletions()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Impossible de suspendre la quête.");
      await loadPendingDeletions();
    } finally {
      setActionLoading(false);
    }
  }

  async function handleReactivate(questId: string) {
    try {
      setActionLoading(true);
      setError("");
      const quest = await reactivateQuest(questId);
      setDeleteNotice(`« ${quest.name} » a été réactivée. Les membres repartiront de zéro.`);
      await Promise.all([loadQuests(), loadSuspendedQuests()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Impossible de réactiver la quête.");
    } finally {
      setActionLoading(false);
    }
  }

  async function resumeOperation(deletion: PendingQuestDeletion) {
    try {
      setActionLoading(true);
      setError("");
      setDeleteNotice("");
      const result = deletion.operation === "suspend"
        ? await suspendQuest(deletion.questId)
        : await deleteQuest(deletion.questId);
      setDeleteNotice(result.message ?? (deletion.operation === "suspend" ? "Suspension terminée." : "Suppression définitive terminée."));
      await Promise.all([loadQuests(), loadDeletedQuests(), loadSuspendedQuests(), loadPendingDeletions()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Impossible de reprendre l'opération.");
      await loadPendingDeletions();
    } finally {
      setActionLoading(false);
    }
  }

  return (
    <main className="min-h-screen bg-[#173d2b] text-white">
      <div className="mx-auto max-w-7xl px-6 py-12">
        <header className="mb-10 flex flex-col gap-5 md:flex-row md:items-end md:justify-between">
          <div>
            <p className="mb-2 text-sm uppercase tracking-[0.3em] text-amber-500">Administration</p>
            <h1 className="text-4xl font-bold">Gestion des quêtes</h1>
            <p className="mt-3 text-gray-300">Créez, modifiez et gérez les quêtes du Pacte du Chêne.</p>
          </div>
          <div className="flex flex-wrap gap-3">
            <Link
              href="/administration/quetes/soumissions"
              className="rounded-lg bg-[#55734e] px-5 py-3 text-center font-semibold hover:bg-[#668c5e]"
            >
              Preuves en attente
            </Link>
            <Link
              href="/administration/quetes/nouvelle"
              className="rounded-lg bg-amber-600 px-5 py-3 text-center font-semibold hover:bg-amber-500"
            >
              + Nouvelle quête
            </Link>
          </div>
        </header>

        {error && (
          <div className="mb-6 rounded-xl border border-red-500/30 bg-red-900/20 p-4 text-red-300">
            {error}
          </div>
        )}

        {deleteNotice && (
          <div role="status" className="mb-6 rounded-xl border border-green-500/30 bg-green-900/20 p-4 text-green-200">
            {deleteNotice}
          </div>
        )}

        {pendingDeletions.length > 0 && (
          <section className="mb-8 rounded-xl border border-orange-500/40 bg-orange-950/30 p-5">
            <h2 className="text-lg font-semibold text-orange-200">Suppressions à reprendre</h2>
            <p className="mt-1 text-sm text-orange-100/70">Une suppression ou remise à zéro a été interrompue. Reprenez l’opération indiquée pour terminer le nettoyage.</p>
            <ul className="mt-4 space-y-2">
              {pendingDeletions.map((deletion) => (
                <li key={deletion.questId} className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-black/20 px-3 py-2">
                  <span>{deletion.questName} <span className="text-xs text-orange-100/60">({deletion.questId})</span></span>
                  <button
                    type="button"
                    disabled={actionLoading}
                    onClick={() => void resumeOperation(deletion)}
                    className="rounded-md border border-orange-400/40 px-3 py-1.5 text-sm font-semibold text-orange-100 hover:bg-orange-900/40 disabled:opacity-50"
                  >
                    {actionLoading ? "Reprise…" : deletion.operation === "suspend" ? "Reprendre la remise à zéro" : "Reprendre la suppression"}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        <h2 className="mb-4 text-2xl font-bold">Quêtes actives</h2>

        {loading && (
          <div className="rounded-xl border border-white/10 bg-black/20 p-8 text-center text-gray-400">
            Chargement des quêtes...
          </div>
        )}

        {!loading && quests.length === 0 && (
          <div className="rounded-xl border border-white/10 bg-black/20 p-10 text-center">
            <h2 className="text-xl font-semibold">Aucune quête active</h2>
            <p className="mt-2 text-gray-400">Créez une nouvelle quête ou restaurez une quête supprimée.</p>
          </div>
        )}

        {!loading && quests.length > 0 && (
          <div className="space-y-6">
            {quests.map((quest) => (
              <article
                key={quest.questId}
                className="overflow-hidden rounded-2xl border border-white/10 bg-black/20"
              >
                <div className="grid gap-0 lg:grid-cols-[320px_1fr]">
                  {quest.imageUrl ? (
                    <img src={quest.imageUrl} alt="" className="h-full min-h-64 w-full object-cover" />
                  ) : (
                    <div className="min-h-64 bg-gradient-to-br from-[#173d2b] to-[#081c13]" />
                  )}

                  <div className="p-6">
                    <div className="flex flex-wrap items-start justify-between gap-4">
                      <div>
                        <p className="text-xs uppercase tracking-[0.2em] text-amber-500">{quest.questId}</p>
                        <h2 className="mt-1 text-2xl font-bold">{quest.name}</h2>
                      </div>
                      <span
                        className={`rounded-full px-3 py-1 text-xs font-semibold ${
                          quest.enabled
                            ? "bg-green-900/50 text-green-300"
                            : "bg-red-900/50 text-red-300"
                        }`}
                      >
                        {quest.enabled ? "Active" : "Désactivée"}
                      </span>
                    </div>

                    <div className="mt-3">
                      <QuestDifficulty value={quest.difficulty} />
                    </div>

                    <p className="mt-4 text-gray-400">{quest.description || "Aucune description."}</p>

                    <div className="mt-5 flex flex-wrap gap-2 text-sm text-gray-400">
                      <span className="rounded-lg bg-amber-900/30 px-3 py-2 text-amber-300">{QUEST_CATEGORY_LABELS[quest.category ?? "MAIN"]}</span>
                      <span className="rounded-lg bg-white/5 px-3 py-2">{quest.steps?.length ?? 0} étape(s)</span>
                      <span className="rounded-lg bg-white/5 px-3 py-2">{quest.objectives?.length ?? 0} objectif(s)</span>
                    </div>

                    <div className="mt-6 flex flex-wrap gap-3 border-t border-white/10 pt-5">
                      <Link
                        href={`/administration/quetes/${quest.questId}`}
                        className="rounded-lg bg-white/10 px-4 py-2 font-semibold hover:bg-white/20"
                      >
                        Modifier
                      </Link>
                      <button
                        type="button"
                        disabled={actionLoading}
                        onClick={() => setQuestToSuspend(quest)}
                        className="rounded-lg border border-orange-600/50 bg-orange-950/30 px-4 py-2 font-semibold text-orange-200 hover:bg-orange-900/50 disabled:opacity-50"
                      >
                        Suspendre
                      </button>
                      <button
                        type="button"
                        disabled={actionLoading}
                        onClick={() => void confirmArchive(quest)}
                        className="rounded-lg border border-amber-700/50 bg-amber-950/30 px-4 py-2 font-semibold text-amber-200 hover:bg-amber-900/50 disabled:opacity-50"
                      >
                        Archiver
                      </button>
                      <button
                        type="button"
                        onClick={() => setQuestToDelete(quest)}
                        className="rounded-lg bg-red-900/60 px-4 py-2 font-semibold text-red-200 hover:bg-red-800"
                      >
                        Supprimer
                      </button>
                    </div>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}

        <section className="mt-14 overflow-hidden rounded-2xl border border-orange-900/40 bg-[#102b1f]/80 shadow-[0_20px_60px_rgba(0,0,0,.18)]">
          <div className="border-b border-orange-900/30 bg-black/15 px-6 py-5">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <p className="text-xs uppercase tracking-[0.28em] text-orange-300">Remises à zéro effectuées</p>
                <h2 className="mt-1 text-2xl font-bold">Quêtes suspendues</h2>
                <p className="mt-2 text-sm text-gray-400">La définition reste conservée. Une réactivation fait repartir les membres de zéro.</p>
              </div>
              <span className="rounded-full bg-orange-900/30 px-3 py-1 text-sm text-orange-200">
                {suspendedQuests.length} quête{suspendedQuests.length > 1 ? "s" : ""}
              </span>
            </div>
          </div>
          {suspendedQuests.length === 0 ? (
            <div className="p-8 text-center text-gray-500">Aucune quête suspendue.</div>
          ) : (
            <div className="divide-y divide-white/5">
              {suspendedQuests.map((quest) => (
                <article key={quest.questId} className="flex flex-col gap-4 px-6 py-5 md:flex-row md:items-center md:justify-between">
                  <div className="min-w-0">
                    <p className="text-xs uppercase tracking-[0.2em] text-orange-300">{quest.questId}</p>
                    <h3 className="mt-1 text-lg font-semibold text-white">{quest.name}</h3>
                    <p className="mt-1 text-sm text-gray-500">Suspendue le {formatDeletedAt(quest.suspendedAt)}</p>
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-2">
                    <button type="button" disabled={actionLoading} onClick={() => void handleReactivate(quest.questId)} className="rounded-lg border border-green-600/40 bg-green-800/30 px-4 py-2 font-semibold text-green-200 hover:bg-green-700/40 disabled:opacity-50">Réactiver</button>
                    <button type="button" disabled={actionLoading} onClick={() => setQuestToDelete(quest)} className="rounded-lg bg-red-900/60 px-4 py-2 font-semibold text-red-200 hover:bg-red-800 disabled:opacity-50">Supprimer définitivement</button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>

        <section className="mt-14 overflow-hidden rounded-2xl border border-amber-900/40 bg-[#102b1f]/80 shadow-[0_20px_60px_rgba(0,0,0,.18)]">
          <div className="border-b border-amber-900/30 bg-black/15 px-6 py-5">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <p className="text-xs uppercase tracking-[0.28em] text-amber-500">Archives</p>
                <h2 className="mt-1 text-2xl font-bold">Quêtes supprimées</h2>
                <p className="mt-2 text-sm text-gray-400">
                  Les quêtes supprimées sont conservées avec leur historique et peuvent être restaurées à tout moment.
                </p>
              </div>
              <span className="rounded-full bg-amber-900/30 px-3 py-1 text-sm text-amber-300">
                {deletedQuests.length} quête{deletedQuests.length > 1 ? "s" : ""}
              </span>
            </div>
          </div>

          {loadingDeleted ? (
            <div className="p-8 text-center text-gray-400">Chargement des archives...</div>
          ) : deletedQuests.length === 0 ? (
            <div className="p-8 text-center text-gray-500">Aucune quête supprimée.</div>
          ) : (
            <div className="divide-y divide-white/5">
              {deletedQuests.map((quest) => (
                <article
                  key={quest.questId}
                  className="flex flex-col gap-4 px-6 py-5 md:flex-row md:items-center md:justify-between"
                >
                  <div className="min-w-0">
                    <p className="text-xs uppercase tracking-[0.2em] text-amber-500">{quest.questId}</p>
                    <h3 className="mt-1 text-lg font-semibold text-white">{quest.name}</h3>
                    <p className="mt-1 text-sm text-gray-500">
                      Supprimée le {formatDeletedAt(quest.deletedAt)}
                    </p>
                  </div>

                  <div className="flex shrink-0 gap-2">
                    <button
                      type="button"
                      onClick={() => setQuestToRestore(quest)}
                      className="rounded-lg border border-amber-600/40 bg-amber-700/30 px-4 py-2 font-semibold text-amber-200 transition hover:bg-amber-600/40"
                    >
                      Restaurer
                    </button>
                    <button
                      type="button"
                      onClick={() => setQuestToDelete(quest)}
                      className="rounded-lg bg-red-900/60 px-4 py-2 font-semibold text-red-200 hover:bg-red-800"
                    >
                      Supprimer
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      </div>

      {questToSuspend && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 px-4 py-6 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="suspend-quest-title"
        >
          <div className="w-full max-w-lg overflow-hidden rounded-2xl border border-orange-900/50 bg-[#10251a] shadow-[0_25px_80px_rgba(0,0,0,.65)]">
            <div className="border-b border-white/10 bg-[#0b1c14] px-6 py-5">
              <p className="text-xs uppercase tracking-[0.25em] text-orange-300">Confirmation</p>
              <h2 id="suspend-quest-title" className="mt-1 text-2xl font-bold text-white">Suspendre et remettre à zéro ?</h2>
            </div>
            <div className="px-6 py-6">
              <p className="text-gray-300">
                Suspendre <strong className="text-white">« {questToSuspend.name} »</strong> ?
              </p>
              <p className="mt-4 text-sm leading-6 text-orange-100">
                Toutes les progressions des membres et les preuves soumises seront définitivement effacées. La quête, ses étapes, objectifs, images et récompenses resteront dans l’administration.
              </p>
              <p className="mt-3 text-sm leading-6 text-gray-400">
                Les exploits, XP, monnaies, transactions et historiques déjà acquis seront conservés. Une réactivation rendra la quête accessible avec une progression vierge.
              </p>
              <div className="mt-6 flex justify-end gap-3">
                <button type="button" disabled={actionLoading} onClick={() => setQuestToSuspend(null)} className="rounded-lg border border-white/10 bg-white/5 px-5 py-2.5 font-semibold text-gray-200 hover:bg-white/10 disabled:opacity-50">Annuler</button>
                <button type="button" disabled={actionLoading} onClick={() => void confirmSuspend()} className="rounded-lg bg-orange-700 px-5 py-2.5 font-semibold text-orange-50 hover:bg-orange-600 disabled:cursor-wait disabled:opacity-50">
                  {actionLoading ? "Suspension…" : "Suspendre et effacer les progressions"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {questToDelete && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 px-4 py-6 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-quest-title"
        >
          <div className="w-full max-w-lg overflow-hidden rounded-2xl border border-amber-900/50 bg-[#10251a] shadow-[0_25px_80px_rgba(0,0,0,.65)]">
            <div className="border-b border-white/10 bg-[#0b1c14] px-6 py-5">
              <p className="text-xs uppercase tracking-[0.25em] text-red-400">Confirmation</p>
              <h2 id="delete-quest-title" className="mt-1 text-2xl font-bold text-white">
                Supprimer la quête ?
              </h2>
            </div>

            <div className="px-6 py-6">
              <p className="text-gray-300">
                Vous êtes sur le point de retirer la quête <strong className="text-white">« {questToDelete.name} »</strong>.
              </p>
              <p className="mt-4 text-sm leading-6 text-gray-400">
                Cette action supprimera définitivement la quête, les progressions des membres, les preuves et les notifications associées. Les exploits déjà débloqués, l'XP, les soldes et les historiques de récompenses seront conservés. Les images encore référencées ne seront pas supprimées.
              </p>

              <div className="mt-6 flex justify-end gap-3">
                <button
                  type="button"
                  disabled={actionLoading}
                  onClick={() => setQuestToDelete(null)}
                  className="rounded-lg border border-white/10 bg-white/5 px-5 py-2.5 font-semibold text-gray-200 hover:bg-white/10 disabled:opacity-50"
                >
                  Annuler
                </button>
                <button
                  type="button"
                  disabled={actionLoading}
                  onClick={() => void confirmDelete()}
                  className="rounded-lg bg-red-800 px-5 py-2.5 font-semibold text-red-100 hover:bg-red-700 disabled:cursor-wait disabled:opacity-50"
                >
                  {actionLoading ? "Suppression..." : "Supprimer définitivement"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {questToRestore && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 px-4 py-6 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="restore-quest-title"
        >
          <div className="w-full max-w-lg overflow-hidden rounded-2xl border border-amber-900/50 bg-[#10251a] shadow-[0_25px_80px_rgba(0,0,0,.65)]">
            <div className="border-b border-white/10 bg-[#0b1c14] px-6 py-5">
              <p className="text-xs uppercase tracking-[0.25em] text-amber-500">Archives</p>
              <h2 id="restore-quest-title" className="mt-1 text-2xl font-bold text-white">
                Restaurer la quête ?
              </h2>
            </div>

            <div className="px-6 py-6">
              <p className="text-gray-300">
                Restaurer <strong className="text-white">« {questToRestore.name} »</strong> et la rendre de nouveau disponible ?
              </p>
              <p className="mt-4 text-sm leading-6 text-gray-400">
                Son historique et les données conservées lors de sa suppression resteront inchangés.
              </p>

              <div className="mt-6 flex justify-end gap-3">
                <button
                  type="button"
                  disabled={actionLoading}
                  onClick={() => setQuestToRestore(null)}
                  className="rounded-lg border border-white/10 bg-white/5 px-5 py-2.5 font-semibold text-gray-200 hover:bg-white/10 disabled:opacity-50"
                >
                  Annuler
                </button>
                <button
                  type="button"
                  disabled={actionLoading}
                  onClick={() => void confirmRestore()}
                  className="rounded-lg bg-amber-700 px-5 py-2.5 font-semibold text-amber-50 hover:bg-amber-600 disabled:cursor-wait disabled:opacity-50"
                >
                  {actionLoading ? "Restauration..." : "Restaurer la quête"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
