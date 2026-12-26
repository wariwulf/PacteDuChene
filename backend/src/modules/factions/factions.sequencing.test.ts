import assert from "node:assert/strict";
import test from "node:test";
import { FactionOrderCounter, Order } from "./factions.model";
import { ordersRepository } from "./factions.repository";
import { factionsService } from "./factions.service";
import type { AuthenticatedUser } from "../auth/auth.types";
import type { FactionId } from "./factions.types";

const factionIds: FactionId[] = [
  "domaine-du-chene",
  "guilde-des-artisans",
  "confrerie-de-lepee",
];

const user: AuthenticatedUser = {
  id: "member-1",
  email: "member@example.test",
  username: "membre",
  role: "MEMBER",
  mustChangePassword: false,
  permissions: [],
  isFactionLeader: false,
};

function input() {
  return {
    kind: "RESOURCE" as const,
    items: [{ itemId: "custom-1", name: "Objet de test", quantity: 1, kind: "CUSTOM" as const }],
  };
}

test("createOrder numbers each faction independently and preserves CMD IDs", async () => {
  const originalGet = factionsService.get;
  const originalReserve = ordersRepository.reserveSequenceNumber;
  const originalCreate = ordersRepository.create;
  const counters = new Map<FactionId, number>();
  const created: Array<Record<string, unknown>> = [];

  factionsService.get = async (id: string) => ({
    factionId: id as FactionId,
    enabled: true,
  } as Awaited<ReturnType<typeof factionsService.get>>);
  ordersRepository.reserveSequenceNumber = async (factionId) => {
    const next = (counters.get(factionId) ?? 0) + 1;
    counters.set(factionId, next);
    return next;
  };
  ordersRepository.create = async (data) => {
    created.push(data as unknown as Record<string, unknown>);
    return data as any;
  };

  try {
    const first = await factionsService.createOrder(user, factionIds[0], input());
    const second = await factionsService.createOrder(user, factionIds[0], input());
    const otherFaction = await factionsService.createOrder(user, factionIds[1], input());

    assert.equal(first.sequenceNumber, 1);
    assert.equal(second.sequenceNumber, 2);
    assert.equal(otherFaction.sequenceNumber, 1);
    assert.match(first.orderId, /^CMD-/);
    assert.deepEqual(created.map((order) => [order.factionId, order.sequenceNumber]), [
      [factionIds[0], 1],
      [factionIds[0], 2],
      [factionIds[1], 1],
    ]);
  } finally {
    factionsService.get = originalGet;
    ordersRepository.reserveSequenceNumber = originalReserve;
    ordersRepository.create = originalCreate;
  }
});

test("simultaneous reservations use one atomic increment per allocation", async () => {
  const originalFindOneAndUpdate = (FactionOrderCounter as any).findOneAndUpdate;
  const counters = new Map<string, number>();
  const calls: Array<{ filter: any; update: any; options: any }> = [];

  (FactionOrderCounter as any).findOneAndUpdate = (filter: any, update: any, options: any) => {
    calls.push({ filter, update, options });
    const value = (counters.get(filter._id) ?? 0) + update.$inc.value;
    counters.set(filter._id, value);
    return { lean: async () => ({ _id: filter._id, value }) };
  };

  try {
    const numbers = await Promise.all(
      Array.from({ length: 40 }, () => ordersRepository.reserveSequenceNumber(factionIds[2])),
    );
    assert.deepEqual([...numbers].sort((a, b) => a - b), Array.from({ length: 40 }, (_, i) => i + 1));
    assert.equal(calls.length, 40);
    assert.ok(calls.every(({ update }) => update.$inc.value === 1));
    assert.ok(calls.every(({ options }) => options.upsert === true));
  } finally {
    (FactionOrderCounter as any).findOneAndUpdate = originalFindOneAndUpdate;
  }
});

test("a simultaneous first-counter upsert race retries against the created counter", async () => {
  const originalFindOneAndUpdate = (FactionOrderCounter as any).findOneAndUpdate;
  let firstCall = true;
  let calls = 0;
  (FactionOrderCounter as any).findOneAndUpdate = (filter: any, update: any, options: any) => {
    calls += 1;
    if (firstCall && options.upsert) {
      firstCall = false;
      const error = new Error("duplicate counter _id") as Error & { code: number };
      error.code = 11000;
      throw error;
    }
    assert.equal(filter._id, factionIds[0]);
    assert.equal(update.$inc.value, 1);
    assert.equal(options.upsert, undefined);
    return { lean: async () => ({ _id: filter._id, value: 1 }) };
  };

  try {
    assert.equal(await ordersRepository.reserveSequenceNumber(factionIds[0]), 1);
    assert.equal(calls, 2);
  } finally {
    (FactionOrderCounter as any).findOneAndUpdate = originalFindOneAndUpdate;
  }
});

test("a failed order insert burns its reserved number", async () => {
  const originalGet = factionsService.get;
  const originalReserve = ordersRepository.reserveSequenceNumber;
  const originalCreate = ordersRepository.create;
  let next = 0;
  let failNextInsert = true;

  factionsService.get = async (id: string) => ({
    factionId: id as FactionId,
    enabled: true,
  } as Awaited<ReturnType<typeof factionsService.get>>);
  ordersRepository.reserveSequenceNumber = async () => ++next;
  ordersRepository.create = async (data) => {
    if (failNextInsert) {
      failNextInsert = false;
      throw new Error("simulated insert failure");
    }
    return data as any;
  };

  try {
    await assert.rejects(
      factionsService.createOrder(user, factionIds[0], input()),
      /simulated insert failure/,
    );
    const nextOrder = await factionsService.createOrder(user, factionIds[0], input());
    assert.equal(next, 2);
    assert.equal(nextOrder.sequenceNumber, 2);
  } finally {
    factionsService.get = originalGet;
    ordersRepository.reserveSequenceNumber = originalReserve;
    ordersRepository.create = originalCreate;
  }
});

test("historical orders may omit sequence numbers and the sequence index is partial and unique", () => {
  const schema = Order.schema;
  const sequencePath = schema.path("sequenceNumber");
  assert.ok(sequencePath);
  assert.equal(sequencePath.options.required, undefined);

  const sequenceIndex = schema.indexes().find(([keys]) =>
    Object.keys(keys).join(",") === "factionId,sequenceNumber",
  );
  assert.ok(sequenceIndex);
  assert.equal(sequenceIndex[1].unique, true);
  assert.deepEqual(sequenceIndex[1].partialFilterExpression, {
    sequenceNumber: { $type: "number" },
  });
});

test("status updates do not overwrite the reserved sequence number", async () => {
  const originalFindOneAndUpdate = (Order as any).findOneAndUpdate;
  let capturedUpdate: any;
  (Order as any).findOneAndUpdate = (_filter: any, update: any) => {
    capturedUpdate = update;
    return { lean: async () => ({ sequenceNumber: 7, status: "ACCEPTED" }) };
  };

  try {
    const updated = await ordersRepository.updateStatus("CMD-test", "PENDING", "ACCEPTED");
    assert.equal((updated as any).sequenceNumber, 7);
    assert.equal(capturedUpdate.$set.status, "ACCEPTED");
    assert.equal("sequenceNumber" in capturedUpdate.$set, false);
  } finally {
    (Order as any).findOneAndUpdate = originalFindOneAndUpdate;
  }
});
