import assert from "node:assert/strict";
import test from "node:test";
import { requireRole } from "../../middleware/role.middleware";
import { PaxDeiDetailsSyncJob } from "./paxdei.details-sync-job.model";
import { paxDeiItemsRepository } from "./paxdei.items.repository";
import { paxDeiItemsService } from "./paxdei.items.service";
import { PaxDeiItemsDetailsSyncService } from "./paxdei.items-details-sync.service";

type Job = Record<string, any>;

async function withGlobalMocks(
  rows: Array<{ itemId: string; metadata?: Record<string, unknown> }>,
  run: (state: { job: Job; items: Map<string, any>; calls: string[]; releaseHeldItem: (() => void) | null }) => Promise<void>,
) {
  const state = { job: null as Job | null, items: new Map<string, any>(), calls: [] as string[], releaseHeldItem: null as (() => void) | null };
  for (const row of rows) state.items.set(row.itemId, { ...row });
  const originals = {
    findById: PaxDeiDetailsSyncJob.findById,
    findOneAndUpdate: PaxDeiDetailsSyncJob.findOneAndUpdate,
    updateOne: PaxDeiDetailsSyncJob.updateOne,
    snapshot: paxDeiItemsRepository.detailsSnapshot,
    findItem: paxDeiItemsRepository.findById,
    syncDetails: paxDeiItemsService.syncItemDetails,
    setTimeout: globalThis.setTimeout,
  };
  const cloneJob = () => state.job ? structuredClone(state.job) : null;
  PaxDeiDetailsSyncJob.findById = (() => ({ lean: async () => cloneJob() })) as never;
  PaxDeiDetailsSyncJob.findOneAndUpdate = ((filter: any, update: any) => ({
    lean: async () => {
      if (filter.status?.$ne === "RUNNING" && state.job?.status === "RUNNING") return null;
      if (filter.status === "RUNNING" && state.job?.status !== "RUNNING") return null;
      state.job = { ...(state.job ?? {}), ...update.$set };
      const job = state.job as Job;
      if (update.$inc) for (const [key, value] of Object.entries(update.$inc)) job[key] = (job[key] ?? 0) + Number(value);
      if (update.$addToSet) for (const [key, value] of Object.entries(update.$addToSet)) {
        if (!job[key].includes(value)) job[key].push(value);
      }
      if (update.$pull) for (const [key, value] of Object.entries(update.$pull)) job[key] = job[key].filter((item: unknown) => item !== value);
      if (update.$unset) for (const key of Object.keys(update.$unset)) delete job[key];
      return cloneJob();
    },
  })) as never;
  PaxDeiDetailsSyncJob.updateOne = (async (_filter: any, update: any) => {
    if (!state.job) return {} as never;
    Object.assign(state.job, update.$set ?? {});
    if (update.$unset) for (const key of Object.keys(update.$unset)) delete state.job[key];
    if (update.$inc) for (const [key, value] of Object.entries(update.$inc)) state.job[key] = (state.job[key] ?? 0) + Number(value);
    if (update.$pop?.pendingItemIds) state.job.pendingItemIds.shift();
    if (update.$addToSet?.failedItemIds && !state.job.failedItemIds.includes(update.$addToSet.failedItemIds)) state.job.failedItemIds.push(update.$addToSet.failedItemIds);
    if (update.$pull?.failedItemIds) state.job.failedItemIds = state.job.failedItemIds.filter((id: string) => id !== update.$pull.failedItemIds);
    return {} as never;
  }) as never;
  paxDeiItemsRepository.detailsSnapshot = async () => rows as never;
  paxDeiItemsRepository.findById = async (id) => state.items.get(id) as never ?? null;
  paxDeiItemsService.syncItemDetails = (async (id: string) => {
    state.calls.push(id);
    if (id === "hold") await new Promise<void>((resolve) => { state.releaseHeldItem = resolve; });
    const item = state.items.get(id);
    if (!item) throw new Error("missing item");
    if (id === "rate" && state.calls.filter((call) => call === id).length === 1) {
      throw Object.assign(new Error("HTTP 429"), { upstreamStatus: 429 });
    }
    if (id === "forbidden") throw Object.assign(new Error("HTTP 403"), { upstreamStatus: 403 });
    if (id === "bad" && state.calls.filter((call) => call === id).length === 1) throw new Error("simulated network failure");
    if ((id === "notfound" || id === "servererror") && state.calls.filter((call) => call === id).length === 1) {
      throw Object.assign(new Error(`HTTP ${id === "notfound" ? 404 : 503}`), { upstreamStatus: id === "notfound" ? 404 : 503 });
    }
    const metadata = id === "partial" ? { description: "found", detailSyncCheckedAt: "now" } : { description: "found", tier: 2, detailSyncCheckedAt: "now" };
    const updated = { ...item, metadata };
    state.items.set(id, updated);
    return updated;
  }) as never;
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void) => {
    queueMicrotask(() => callback());
    return 0 as never;
  }) as unknown as typeof setTimeout;

  try {
    await run(state as { job: Job; items: Map<string, any>; calls: string[]; releaseHeldItem: (() => void) | null });
  } finally {
    PaxDeiDetailsSyncJob.findById = originals.findById;
    PaxDeiDetailsSyncJob.findOneAndUpdate = originals.findOneAndUpdate;
    PaxDeiDetailsSyncJob.updateOne = originals.updateOne;
    paxDeiItemsRepository.detailsSnapshot = originals.snapshot;
    paxDeiItemsRepository.findById = originals.findItem;
    paxDeiItemsService.syncItemDetails = originals.syncDetails;
    globalThis.setTimeout = originals.setTimeout;
  }
}

async function waitFor(predicate: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail("Timed out waiting for the mocked sync worker.");
}

test("global sync persists progress, pauses on 429, resumes pending items, and retries only failures", async () => {
  await withGlobalMocks(
    [
      { itemId: "complete", metadata: { description: "old", tier: 2 } },
      { itemId: "ok" },
      { itemId: "partial" },
      { itemId: "bad" },
      { itemId: "notfound" },
      { itemId: "servererror" },
      { itemId: "rate" },
    ],
    async (state) => {
      const service = new PaxDeiItemsDetailsSyncService();
      const started = await service.start(750);
      assert.equal(started.total, 6);
      await assert.rejects(() => service.start(750), /déjà en cours/);
      await waitFor(() => state.job?.status === "PAUSED");
      await (service as any).worker;
      assert.equal(state.job.processed, 5);
      assert.equal(state.job.succeeded, 1);
      assert.equal(state.job.partial, 1);
      assert.equal(state.job.failed, 3);
      assert.deepEqual(state.job.failedItemIds, ["bad", "notfound", "servererror"]);
      assert.deepEqual(state.job.pendingItemIds, ["rate"]);

      await assert.rejects(() => service.resume(), /Reprise possible après/);
      state.job.resumeAfter = new Date(0);
      await service.resume();
      await waitFor(() => state.job?.status === "COMPLETED");
      await (service as any).worker;
      assert.equal(state.job.succeeded, 2);
      assert.equal(state.job.pendingItemIds.length, 0);

      await service.retryFailed();
      await waitFor(() => state.job?.status === "COMPLETED" && state.job.processed === 9);
      await (service as any).worker;
      assert.equal(state.job.succeeded, 5);
      assert.equal(state.job.failed, 3, "failed counts failed attempts historically");
      assert.deepEqual(state.calls, ["ok", "partial", "bad", "notfound", "servererror", "rate", "rate", "bad", "notfound", "servererror"]);
      assert.deepEqual(state.job.failedItemIds, []);
    },
  );
});

test("an interrupted RUNNING job is persisted as PAUSED and waits for explicit admin resume", async () => {
  await withGlobalMocks([{ itemId: "pending" }], async (state) => {
    const service = new PaxDeiItemsDetailsSyncService();
    state.job = { _id: "global", status: "RUNNING", pendingItemIds: ["pending"], failedItemIds: [], total: 1, processed: 0, succeeded: 0, partial: 0, failed: 0, delayMs: 750 };
    await service.recoverAfterRestart();
    assert.equal(state.job.status, "PAUSED");
    assert.deepEqual(state.calls, [], "restart recovery must not contact Gaming.Tools automatically");
    await service.resume();
    await waitFor(() => state.job?.status === "COMPLETED");
    await (service as any).worker;
    assert.deepEqual(state.calls, ["pending"]);
  });
});

test("HTTP 403 pauses the global job without removing or retrying the current object", async () => {
  await withGlobalMocks([{ itemId: "forbidden" }], async (state) => {
    const service = new PaxDeiItemsDetailsSyncService();
    await service.start(750);
    await waitFor(() => state.job?.status === "PAUSED");
    await (service as any).worker;
    assert.deepEqual(state.job.pendingItemIds, ["forbidden"]);
    assert.equal(state.job.processed, 0);
    assert.deepEqual(state.calls, ["forbidden"]);
    assert.ok(Date.parse(state.job.resumeAfter) > Date.now(), "403 must persist a cooldown like 429");
  });
});

test("retryFailed preserves a paused 100-item queue and appends ten unique failed IDs", async () => {
  const rows = Array.from({ length: 100 }, (_, index) => ({ itemId: index < 70 ? `pending-${index}` : `failed-${index - 70}` }));
  await withGlobalMocks(rows, async (state) => {
    const service = new PaxDeiItemsDetailsSyncService();
    const originalPending = Array.from({ length: 70 }, (_, index) => `pending-${index}`);
    const failures = Array.from({ length: 10 }, (_, index) => `failed-${index}`);
    state.job = { _id: "global", status: "PAUSED", pendingItemIds: originalPending, failedItemIds: failures, total: 100, processed: 20, succeeded: 10, partial: 0, failed: 10, delayMs: 750 };
    (service as any).launchWorker = () => undefined;
    const result = await service.retryFailed();
    assert.equal(result.pending, 80);
    assert.equal(state.job.total, 110);
    assert.equal(state.job.processed, 20);
    assert.equal(state.job.succeeded, 10);
    assert.equal(state.job.failed, 10);
    assert.deepEqual(state.job.pendingItemIds.slice(0, 70), originalPending);
    assert.deepEqual(state.job.pendingItemIds.slice(70), failures);
    assert.deepEqual(state.calls, [], "claiming retry must not lose or skip queued work");
  });
});

test("start, resume, and retryFailed all honor a future Gaming.Tools cooldown", async () => {
  await withGlobalMocks([{ itemId: "candidate" }], async (state) => {
    const service = new PaxDeiItemsDetailsSyncService();
    state.job = { _id: "global", status: "PAUSED", pendingItemIds: ["candidate"], failedItemIds: ["failed"], total: 1, processed: 0, succeeded: 0, partial: 0, failed: 0, delayMs: 750, resumeAfter: new Date(Date.now() + 120_000) };
    await assert.rejects(() => service.start(), /Reprise possible après/);
    await assert.rejects(() => service.resume(), /Reprise possible après/);
    await assert.rejects(() => service.retryFailed(), /Reprise possible après/);
    assert.deepEqual(state.calls, []);
  });
});

test("explicit recheck queues only incomplete NO_DATA/PARTIAL items and keeps pending work", async () => {
  const rows = [
    { itemId: "complete", metadata: { detailSyncStatus: "COMPLETE" } },
    { itemId: "no-data", metadata: { detailSyncStatus: "NO_DATA" } },
    { itemId: "partial", metadata: { detailSyncStatus: "PARTIAL", description: "known" } },
    { itemId: "failed", metadata: { detailSyncStatus: "NO_DATA" } },
  ];
  await withGlobalMocks(rows, async (state) => {
    const service = new PaxDeiItemsDetailsSyncService();
    state.job = { _id: "global", status: "COMPLETED", pendingItemIds: ["still-pending"], failedItemIds: ["failed"], total: 3, processed: 2, succeeded: 1, partial: 1, failed: 0, delayMs: 750 };
    (service as any).launchWorker = () => undefined;
    const result = await service.recheckIncomplete();
    assert.equal(result.pending, 3);
    assert.equal(state.job.total, 5);
    assert.deepEqual(state.job.pendingItemIds, ["still-pending", "no-data", "partial"]);
    assert.deepEqual(state.calls, []);
  });
});

test("a new automatic task does not redownload objects already classified NO_DATA or PARTIAL", async () => {
  await withGlobalMocks([
    { itemId: "no-data", metadata: { detailSyncStatus: "NO_DATA" } },
    { itemId: "partial", metadata: { detailSyncStatus: "PARTIAL" } },
    { itemId: "complete", metadata: { detailSyncStatus: "COMPLETE" } },
  ], async (state) => {
    const service = new PaxDeiItemsDetailsSyncService();
    const started = await service.start(750);
    assert.equal(started.total, 0);
    await waitFor(() => state.job?.status === "COMPLETED");
    await (service as any).worker;
    assert.deepEqual(state.calls, []);
  });
});

test("control waits for a completed worker to release before starting the next task", async () => {
  await withGlobalMocks([], async (state) => {
    const service = new PaxDeiItemsDetailsSyncService();
    state.job = { _id: "global", status: "COMPLETED", pendingItemIds: [], failedItemIds: [], total: 0, processed: 0, succeeded: 0, partial: 0, failed: 0, delayMs: 750 };
    let release!: () => void;
    (service as any).worker = new Promise<void>((resolve) => { release = resolve; });
    let launched = 0;
    (service as any).launchWorker = () => { launched += 1; };
    let finished = false;
    const start = service.start().then(() => { finished = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(finished, false);
    assert.equal(launched, 0);
    release();
    await start;
    assert.equal(launched, 1);
    assert.equal(state.job.status, "RUNNING");
  });
});

test("resume after a manual pause waits until the previous worker has released", async () => {
  await withGlobalMocks([{ itemId: "pending" }], async (state) => {
    const service = new PaxDeiItemsDetailsSyncService();
    state.job = { _id: "global", status: "PAUSED", pendingItemIds: ["pending"], failedItemIds: [], total: 1, processed: 0, succeeded: 0, partial: 0, failed: 0, delayMs: 750 };
    let release!: () => void;
    (service as any).worker = new Promise<void>((resolve) => { release = resolve; });
    let launched = 0;
    (service as any).launchWorker = () => { launched += 1; };
    let finished = false;
    const resume = service.resume().then(() => { finished = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(finished, false);
    assert.equal(launched, 0);
    release();
    await resume;
    assert.equal(launched, 1);
    assert.equal(state.job.status, "RUNNING");
  });
});

test("stop requests let the in-flight item finish before pausing", async () => {
  await withGlobalMocks([{ itemId: "hold" }, { itemId: "later" }], async (state) => {
    const service = new PaxDeiItemsDetailsSyncService();
    await service.start(750);
    await waitFor(() => Boolean(state.releaseHeldItem));
    await service.stop();
    state.releaseHeldItem?.();
    await waitFor(() => state.job?.status === "PAUSED");
    await service.resume();
    await waitFor(() => state.job?.status === "COMPLETED");
    await (service as any).worker;
    assert.equal(state.job.processed, 2);
    assert.deepEqual(state.calls, ["hold", "later"]);
  });
});

test("the global sync route role guard admits ADMIN/OWNER and rejects ordinary members", () => {
  const middleware = requireRole("ADMIN", "OWNER");
  for (const role of ["ADMIN", "OWNER"]) {
    let passed = false;
    middleware(
      { user: { role } } as never,
      {} as never,
      (() => { passed = true; }) as never,
    );
    assert.equal(passed, true);
  }
  let responseStatus = 0;
  let passed = false;
  const response: any = {
    status(code: number) { responseStatus = code; return this; },
    json() { return this; },
  };
  middleware(
    { user: { role: "MEMBER" } } as never,
    response,
    (() => { passed = true; }) as never,
  );
  assert.equal(responseStatus, 403);
  assert.equal(passed, false);
});
