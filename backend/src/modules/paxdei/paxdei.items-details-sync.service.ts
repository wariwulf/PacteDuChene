import { PaxDeiDetailsSyncJob, type PaxDeiDetailsSyncJobData } from "./paxdei.details-sync-job.model";
import { paxDeiItemsRepository } from "./paxdei.items.repository";
import { paxDeiItemsService } from "./paxdei.items.service";

const JOB_ID = "global";
const DEFAULT_DELAY_MS = 1500;
const MIN_DELAY_MS = 750;
const MAX_DELAY_MS = 30_000;
const DEFAULT_429_COOLDOWN_MS = 60_000;
const DEFAULT_403_COOLDOWN_MS = 5 * 60_000;

type SnapshotRow = { itemId: string; metadata?: Record<string, unknown> | null };

function hasDescription(metadata: Record<string, unknown> | null | undefined) {
  return typeof metadata?.description === "string" && Boolean(metadata.description.trim());
}

function hasTier(metadata: Record<string, unknown> | null | undefined) {
  const value = metadata?.tier;
  const tier = typeof value === "number" ? value : typeof value === "string" && /^[1-5]$/.test(value) ? Number(value) : Number.NaN;
  return Number.isInteger(tier) && tier >= 1 && tier <= 5;
}

function summarize(rows: SnapshotRow[]) {
  const withDescription = rows.filter((row) => hasDescription(row.metadata)).length;
  const withTier = rows.filter((row) => hasTier(row.metadata)).length;
  const recheckableItems = rows.filter((row) =>
    (row.metadata?.detailSyncStatus === "NO_DATA" || row.metadata?.detailSyncStatus === "PARTIAL") &&
    (!hasDescription(row.metadata) || !hasTier(row.metadata)),
  ).length;
  return {
    totalItems: rows.length,
    withDescription,
    withoutDescription: rows.length - withDescription,
    withTier,
    withoutTier: rows.length - withTier,
    recheckableItems,
  };
}

function publicJob(job: PaxDeiDetailsSyncJobData | null) {
  if (!job) {
    return {
      status: "IDLE" as const,
      total: 0,
      processed: 0,
      succeeded: 0,
      partial: 0,
      failed: 0,
      pending: 0,
      failedItemIds: [],
      currentItemId: null,
      delayMs: DEFAULT_DELAY_MS,
      lastError: null,
      resumeAfter: null,
      updatedAt: null,
    };
  }
  return {
    status: job.status,
    total: job.total,
    processed: job.processed,
    succeeded: job.succeeded,
    partial: job.partial,
    failed: job.failed,
    pending: job.pendingItemIds.length,
    failedItemIds: job.failedItemIds,
    currentItemId: job.currentItemId ?? null,
    delayMs: job.delayMs,
    lastError: job.lastError ?? null,
    resumeAfter: job.resumeAfter ?? null,
    updatedAt: job.updatedAt,
  };
}

export class PaxDeiItemsDetailsSyncService {
  private worker: Promise<void> | null = null;

  private async loadControlJob() {
    let job = await PaxDeiDetailsSyncJob.findById(JOB_ID).lean() as PaxDeiDetailsSyncJobData | null;
    if (job?.status === "RUNNING") throw new Error("Une synchronisation globale est déjà en cours.");
    const previousWorker = this.worker;
    if (previousWorker) await previousWorker;
    job = await PaxDeiDetailsSyncJob.findById(JOB_ID).lean() as PaxDeiDetailsSyncJobData | null;
    if (job?.status === "RUNNING") throw new Error("Une synchronisation globale est déjà en cours.");
    return job;
  }

  private assertCooldownExpired(job: PaxDeiDetailsSyncJobData | null) {
    if (job?.resumeAfter && new Date(job.resumeAfter).getTime() > Date.now()) {
      throw new Error(`Gaming.Tools a imposé une pause. Reprise possible après ${new Date(job.resumeAfter).toLocaleTimeString("fr-FR")}.`);
    }
  }

  async getStatus() {
    const [rows, job] = await Promise.all([
      paxDeiItemsRepository.detailsSnapshot() as Promise<SnapshotRow[]>,
      PaxDeiDetailsSyncJob.findById(JOB_ID).lean(),
    ]);
    return { catalogue: summarize(rows), job: publicJob(job as PaxDeiDetailsSyncJobData | null) };
  }

  async start(delayMs = DEFAULT_DELAY_MS) {
    const existing = await this.loadControlJob();
    this.assertCooldownExpired(existing);
    if (existing?.status === "PAUSED") {
      throw new Error("La tâche est en pause. Reprenez-la ou choisissez une action de relance dédiée.");
    }
    const rows = await paxDeiItemsRepository.detailsSnapshot() as SnapshotRow[];
    const incomplete = rows
      .filter((row) => {
        const status = row.metadata?.detailSyncStatus;
        const alreadyClassified = status === "COMPLETE" || status === "PARTIAL" || status === "NO_DATA";
        return (!hasDescription(row.metadata) || !hasTier(row.metadata)) && !alreadyClassified && !row.metadata?.detailSyncCheckedAt;
      })
      .map((row) => row.itemId);
    const safeDelay = Math.min(Math.max(Math.floor(delayMs) || DEFAULT_DELAY_MS, MIN_DELAY_MS), MAX_DELAY_MS);
    const initial = {
      _id: JOB_ID,
      status: "RUNNING",
      pendingItemIds: incomplete,
      failedItemIds: [],
      total: incomplete.length,
      processed: 0,
      succeeded: 0,
      partial: 0,
      failed: 0,
      delayMs: safeDelay,
      stopRequested: false,
      currentItemId: undefined,
      lastError: undefined,
      resumeAfter: undefined,
      startedAt: new Date(),
      updatedAt: new Date(),
    };
    const { _id: _jobId, currentItemId: _currentItem, ...initialState } = initial;
    let claimed;
    try {
      claimed = await PaxDeiDetailsSyncJob.findOneAndUpdate(
        { _id: JOB_ID, status: { $ne: "RUNNING" } },
        { $set: initialState, $unset: { resumeAfter: 1, lastError: 1, currentItemId: 1 } },
        { upsert: true, new: true },
      ).lean();
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && Number(error.code) === 11000) {
        throw new Error("Une synchronisation globale est déjà en cours.");
      }
      throw error;
    }
    if (!claimed) throw new Error("Une synchronisation globale est déjà en cours.");
    this.launchWorker();
    return publicJob(initial as unknown as PaxDeiDetailsSyncJobData);
  }

  async stop() {
    await PaxDeiDetailsSyncJob.updateOne({ _id: JOB_ID, status: "RUNNING" }, { $set: { stopRequested: true } });
    return this.getStatus();
  }

  async resume() {
    const job = await this.loadControlJob();
    if (!job) throw new Error("Aucune synchronisation à reprendre.");
    this.assertCooldownExpired(job);
    if (!job.pendingItemIds.length) throw new Error("Aucun objet restant à traiter.");
    const claimed = await PaxDeiDetailsSyncJob.findOneAndUpdate(
      { _id: JOB_ID, status: { $ne: "RUNNING" } },
      { $set: { status: "RUNNING", stopRequested: false }, $unset: { lastError: 1, resumeAfter: 1 } },
      { new: true },
    ).lean();
    if (!claimed) throw new Error("Une synchronisation globale est déjà en cours.");
    this.launchWorker();
    return publicJob(claimed as PaxDeiDetailsSyncJobData);
  }

  async retryFailed() {
    const job = await this.loadControlJob();
    this.assertCooldownExpired(job);
    if (!job?.failedItemIds.length) throw new Error("Aucun objet en échec à relancer.");
    const pending = [...new Set(job.pendingItemIds)];
    const pendingSet = new Set(pending);
    const retryIds = [...new Set(job.failedItemIds)].filter((itemId) => !pendingSet.has(itemId));
    const mergedPending = [...pending, ...retryIds];
    const claimed = await PaxDeiDetailsSyncJob.findOneAndUpdate(
      { _id: JOB_ID, status: { $ne: "RUNNING" } },
      {
        $set: { status: "RUNNING", stopRequested: false, pendingItemIds: mergedPending, total: job.total + retryIds.length },
        $unset: { resumeAfter: 1, currentItemId: 1 },
      },
      { new: true },
    ).lean();
    if (!claimed) throw new Error("Une synchronisation globale est déjà en cours.");
    this.launchWorker();
    return publicJob(claimed as PaxDeiDetailsSyncJobData);
  }

  async recheckIncomplete() {
    const job = await this.loadControlJob();
    this.assertCooldownExpired(job);
    if (!job) throw new Error("Aucune tâche de synchronisation initialisée.");
    const rows = await paxDeiItemsRepository.detailsSnapshot() as SnapshotRow[];
    const failedIds = new Set(job.failedItemIds);
    const pending = [...new Set(job.pendingItemIds)];
    const pendingSet = new Set(pending);
    const candidates = rows
      .filter((row) =>
        (row.metadata?.detailSyncStatus === "NO_DATA" || row.metadata?.detailSyncStatus === "PARTIAL") &&
        (!hasDescription(row.metadata) || !hasTier(row.metadata)) &&
        !failedIds.has(row.itemId) &&
        !pendingSet.has(row.itemId),
      )
      .map((row) => row.itemId);
    const mergedPending = [...pending, ...candidates];
    if (!candidates.length && !pending.length) throw new Error("Aucun objet NO_DATA ou PARTIAL à revérifier.");
    const claimed = await PaxDeiDetailsSyncJob.findOneAndUpdate(
      { _id: JOB_ID, status: { $ne: "RUNNING" } },
      {
        $set: {
          status: "RUNNING",
          stopRequested: false,
          pendingItemIds: mergedPending,
          total: job.total + candidates.length,
        },
        $unset: { resumeAfter: 1, currentItemId: 1 },
      },
      { new: true },
    ).lean();
    if (!claimed) throw new Error("Une synchronisation globale est déjà en cours.");
    this.launchWorker();
    return publicJob(claimed as PaxDeiDetailsSyncJobData);
  }

  async recoverAfterRestart() {
    const interrupted = await PaxDeiDetailsSyncJob.findOneAndUpdate(
      { _id: JOB_ID, status: "RUNNING" },
      { $set: { status: "PAUSED", stopRequested: false, lastError: "Traitement interrompu par le redémarrage du backend." }, $unset: { currentItemId: 1 } },
      { new: true },
    ).lean() as PaxDeiDetailsSyncJobData | null;
    if (interrupted && !interrupted.pendingItemIds.length) {
      await PaxDeiDetailsSyncJob.updateOne({ _id: JOB_ID }, { $set: { status: "COMPLETED" } });
    }
  }

  private launchWorker() {
    if (this.worker) return;
    this.worker = this.process().catch(async (error) => {
      const message = error instanceof Error ? error.message.slice(0, 500) : "Erreur de synchronisation.";
      console.error("[PaxDei] Le worker de détails a été interrompu", message);
      await PaxDeiDetailsSyncJob.updateOne({ _id: JOB_ID }, { $set: { status: "PAUSED", lastError: message }, $unset: { currentItemId: 1 } });
    }).finally(() => {
      this.worker = null;
    });
  }

  private async process() {
    while (true) {
      const job = await PaxDeiDetailsSyncJob.findById(JOB_ID).lean() as PaxDeiDetailsSyncJobData | null;
      if (!job || job.status !== "RUNNING") return;
      if (job.stopRequested) {
        await PaxDeiDetailsSyncJob.updateOne({ _id: JOB_ID }, { $set: { status: "PAUSED", stopRequested: false }, $unset: { currentItemId: 1 } });
        return;
      }
      const itemId = job.pendingItemIds[0];
      if (!itemId) {
        await PaxDeiDetailsSyncJob.updateOne({ _id: JOB_ID }, { $set: { status: "COMPLETED" }, $unset: { currentItemId: 1 } });
        return;
      }
      await PaxDeiDetailsSyncJob.updateOne({ _id: JOB_ID }, { $set: { currentItemId: itemId } });
      let outcome: "succeeded" | "partial" | "failed" = "failed";
      let errorMessage = "";
      try {
        const stored = await paxDeiItemsRepository.findById(itemId);
        const alreadyChecked = Boolean(stored?.metadata && (stored.metadata as Record<string, unknown>).detailSyncCheckedAt);
        const item = alreadyChecked ? stored : await paxDeiItemsService.syncItemDetails(itemId);
        if (!item) throw new Error("Objet absent du catalogue MongoDB.");
        outcome = hasDescription(item.metadata) && hasTier(item.metadata) ? "succeeded" : "partial";
      } catch (error) {
        errorMessage = error instanceof Error ? error.message.slice(0, 500) : "Erreur inconnue.";
        const status = error && typeof error === "object" && "upstreamStatus" in error ? Number((error as { upstreamStatus?: unknown }).upstreamStatus) : undefined;
        if (status === 403 || status === 429) {
          const suppliedDelay = error && typeof error === "object" && "retryAfterMs" in error ? Number((error as { retryAfterMs?: unknown }).retryAfterMs) : Number.NaN;
          const cooldown = status === 429
            ? Math.max(Number.isFinite(suppliedDelay) ? suppliedDelay : DEFAULT_429_COOLDOWN_MS, DEFAULT_429_COOLDOWN_MS)
            : DEFAULT_403_COOLDOWN_MS;
          await PaxDeiDetailsSyncJob.updateOne({ _id: JOB_ID }, { $set: { status: "PAUSED", resumeAfter: new Date(Date.now() + cooldown), lastError: `HTTP ${status}: traitement mis en pause pour éviter des requêtes répétées. Reprise après ${Math.ceil(cooldown / 1000)} secondes.` }, $unset: { currentItemId: 1 } });
          return;
        }
      }
      const update: Record<string, unknown> = {
        $pop: { pendingItemIds: -1 },
        $inc: { processed: 1, [outcome]: 1 },
        $set: { updatedAt: new Date() },
        $unset: { currentItemId: 1 },
      };
      if (outcome === "failed") {
        update.$addToSet = { failedItemIds: itemId };
        (update.$set as Record<string, unknown>).lastError = `${itemId}: ${errorMessage}`;
      } else {
        update.$unset = { lastError: 1 };
        update.$pull = { failedItemIds: itemId };
      }
      await PaxDeiDetailsSyncJob.updateOne({ _id: JOB_ID }, update);
      if (outcome === "failed") {
        const failure = errorMessage;
        const status = /HTTP 404/.test(failure) ? "404 page absente" : "détails non synchronisés";
        console.warn(`[PaxDei] Détail ${itemId}: ${status}: ${failure}`);
      }
      if (job.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, job.delayMs));
    }
  }
}

export const paxDeiItemsDetailsSyncService = new PaxDeiItemsDetailsSyncService();
