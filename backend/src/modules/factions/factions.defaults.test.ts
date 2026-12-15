import assert from "node:assert/strict";
import test from "node:test";
import { Faction } from "./factions.model";
import { factionsRepository } from "./factions.repository";
import { factionsService } from "./factions.service";
import type { FactionConfigData, FactionId } from "./factions.types";

const factionIds: FactionId[] = [
  "domaine-du-chene",
  "guilde-des-artisans",
  "confrerie-de-lepee",
];

async function withFactionModelMocks<T>(
  initial: FactionConfigData[],
  run: (state: {
    documents: Map<string, FactionConfigData>;
    updates: Array<{ filter: Record<string, unknown>; update: Record<string, unknown>; options: Record<string, unknown> }>;
  }) => Promise<T>,
): Promise<T> {
  const originals = {
    findOneAndUpdate: (Faction as any).findOneAndUpdate,
    findOne: (Faction as any).findOne,
    find: (Faction as any).find,
  };
  const state = {
    documents: new Map(initial.map((faction) => [faction.factionId, { ...faction, memberRoleIds: [...faction.memberRoleIds] }])),
    updates: [] as Array<{ filter: Record<string, unknown>; update: Record<string, unknown>; options: Record<string, unknown> }>,
  };
  const copy = (faction: FactionConfigData | undefined) => faction
    ? { ...faction, memberRoleIds: [...faction.memberRoleIds] }
    : null;

  (Faction as any).findOneAndUpdate = (
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options: Record<string, unknown>,
  ) => {
    state.updates.push({ filter, update, options });
    const factionId = filter.factionId as FactionId;
    let existing = state.documents.get(factionId);
    if (!existing && options.upsert) {
      const insert = (update.$setOnInsert ?? update.$set) as FactionConfigData;
      existing = { ...insert, memberRoleIds: [...insert.memberRoleIds] };
      state.documents.set(factionId, existing);
    } else if (existing && update.$set) {
      Object.assign(existing, update.$set);
    }
    return { lean: async () => copy(existing) };
  };
  (Faction as any).findOne = (filter: Record<string, unknown>) => ({
    lean: async () => copy(state.documents.get(filter.factionId as FactionId)),
  });
  (Faction as any).find = (filter: Record<string, unknown>) => ({
    sort() { return this; },
    lean: async () => [...state.documents.values()]
      .filter((faction) => filter.enabled === undefined || faction.enabled === filter.enabled)
      .map((faction) => copy(faction)),
  });

  try {
    return await run(state);
  } finally {
    (Faction as any).findOneAndUpdate = originals.findOneAndUpdate;
    (Faction as any).findOne = originals.findOne;
    (Faction as any).find = originals.find;
  }
}

test("faction upsert inserts defaults only when the faction does not exist", async () => {
  await withFactionModelMocks([], async ({ documents, updates }) => {
    const defaultFaction: FactionConfigData = {
      factionId: "domaine-du-chene",
      name: "Domaine du Chêne",
      shortName: "Domaine",
      description: "Configuration par défaut",
      icon: "🌳",
      leaderRoleId: "1523341164558946335",
      memberRoleIds: ["1485572407241736314"],
      orderChannelId: "1549033248535879720",
      enabled: true,
    };

    const inserted = await factionsRepository.upsert(defaultFaction);

    assert.deepEqual(inserted, defaultFaction);
    assert.deepEqual(documents.get(defaultFaction.factionId), defaultFaction);
    assert.deepEqual(updates[0].update, { $setOnInsert: defaultFaction });
    assert.equal(updates[0].options.upsert, true);
  });
});

test("administrative faction updates continue to use $set", async () => {
  const existing: FactionConfigData = {
    factionId: "domaine-du-chene",
    name: "Nom personnalisé",
    shortName: "Domaine personnalisé",
    description: "Configuration conservée",
    icon: "🌳",
    leaderRoleId: "1523341164558946335",
    memberRoleIds: ["1485572407241736314"],
    orderChannelId: "1485731104831963146",
    enabled: true,
  };
  const patch = { orderChannelId: "1485731104831963147" };

  await withFactionModelMocks([existing], async ({ documents, updates }) => {
    const updated = await factionsRepository.update(existing.factionId, patch);

    assert.deepEqual(updates[0].update, { $set: patch });
    assert.equal(updated?.orderChannelId, patch.orderChannelId);
    assert.deepEqual(documents.get(existing.factionId), { ...existing, ...patch });
  });
});

test("ensureDefaults, list, and get preserve custom faction settings including a shared order channel", async () => {
  const sharedChannelId = "1549033248535879720";
  const configured: FactionConfigData[] = factionIds.map((factionId, index) => ({
    factionId,
    name: `Nom personnalisé ${index + 1}`,
    shortName: `Personnalisée ${index + 1}`,
    description: `Description conservée ${index + 1}`,
    icon: ["🌳", "⚒️", "⚔️"][index],
    leaderRoleId: `15233411645589463${index + 1}`,
    memberRoleIds: [`14855724072417363${index + 1}`],
    orderChannelId: sharedChannelId,
    enabled: true,
  }));

  await withFactionModelMocks(configured, async ({ documents, updates }) => {
    await factionsService.ensureDefaults();
    const firstList = await factionsService.list();
    const firstGets = await Promise.all(factionIds.map((factionId) => factionsService.get(factionId)));
    await factionsService.ensureDefaults();
    const secondList = await factionsService.list();
    const secondGets = await Promise.all(factionIds.map((factionId) => factionsService.get(factionId)));

    for (const faction of configured) {
      assert.deepEqual(documents.get(faction.factionId), faction);
      assert.equal((await factionsService.get(faction.factionId)).orderChannelId, sharedChannelId);
    }
    for (const result of [...firstList, ...secondList, ...firstGets, ...secondGets]) {
      assert.equal(result.orderChannelId, sharedChannelId);
    }
    assert.equal(documents.size, 3);
    assert.ok(updates.every(({ update }) => "$setOnInsert" in update && !("$set" in update)));
  });
});
