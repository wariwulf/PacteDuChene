import assert from "node:assert/strict";
import test from "node:test";
import { isTransactionsUnsupported } from "./quests.transaction-errors";

test("recognizes the replica-set transaction-number error", () => {
  assert.equal(
    isTransactionsUnsupported(
      new Error("Transaction numbers are only allowed on a replica set member or mongos"),
    ),
    true,
  );
});

test("recognizes an explicit unsupported-transaction message", () => {
  assert.equal(
    isTransactionsUnsupported(new Error("Transactions are not supported by this deployment")),
    true,
  );
});

test("recognizes an unsupported-transaction message nested in originalError", () => {
  const wrapped = Object.assign(
    new Error("This MongoDB deployment does not support retryable writes."),
    {
      originalError: Object.assign(
        new Error("Transaction numbers are only allowed on a replica set member or mongos"),
        { code: 20 },
      ),
    },
  );

  assert.equal(isTransactionsUnsupported(wrapped), true);
});

test("recognizes an unsupported-transaction message nested in cause", () => {
  const wrapped = Object.assign(new Error("Transaction wrapper failed"), {
    cause: Object.assign(new Error("Transactions are not supported by this deployment"), {
      originalError: new Error("inner detail"),
    }),
  });

  assert.equal(isTransactionsUnsupported(wrapped), true);
});

test("does not classify code 20 alone as an unsupported transaction", () => {
  assert.equal(isTransactionsUnsupported(Object.assign(new Error("Illegal operation"), { code: 20 })), false);
});

test("does not classify the retryable-writes message as an unsupported transaction", () => {
  assert.equal(
    isTransactionsUnsupported(new Error("This MongoDB deployment does not support retryable writes.")),
    false,
  );
});

test("does not classify a generic transaction failure as unsupported transactions", () => {
  assert.equal(isTransactionsUnsupported(new Error("Transaction aborted because of a write conflict")), false);
});

test("handles cyclic error chains and throwing property getters safely", () => {
  const cyclic: Record<string, unknown> = { code: 20 };
  cyclic.cause = cyclic;
  Object.defineProperty(cyclic, "originalError", {
    get() {
      throw new Error("unreadable error property");
    },
  });

  assert.equal(isTransactionsUnsupported(cyclic), false);
});
