const MAX_ERROR_CHAIN_NODES = 32;

const TRANSACTION_UNSUPPORTED_PATTERNS = [
  /\btransaction numbers are only allowed on (?:a )?replica set(?: member)?(?: or mongos)?\b/i,
  /\btransactions? (?:are|is) only allowed on (?:a )?replica set(?: member)?(?: or mongos)?\b/i,
  /\btransactions? (?:are|is) not supported\b/i,
  /\b(?:this )?(?:deployment|server|cluster) does not support transactions?\b/i,
  /\btransactions? support (?:is )?(?:not available|unsupported)\b/i,
];

function readErrorProperty(value: object, key: string): unknown {
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

function isExplicitTransactionUnsupportedMessage(value: unknown): boolean {
  return (
    typeof value === "string" &&
    TRANSACTION_UNSUPPORTED_PATTERNS.some((pattern) => pattern.test(value))
  );
}

/**
 * Detects explicit server messages indicating that transactions are unavailable.
 * It deliberately ignores error code 20 and retryable-write messages on their own.
 */
export function isTransactionsUnsupported(error: unknown): boolean {
  const pending: unknown[] = [error];
  const visited = new Set<object>();
  let inspectedNodes = 0;

  while (pending.length > 0 && inspectedNodes < MAX_ERROR_CHAIN_NODES) {
    const current = pending.pop();
    inspectedNodes += 1;

    if (isExplicitTransactionUnsupportedMessage(current)) return true;
    if ((typeof current !== "object" && typeof current !== "function") || current === null) {
      continue;
    }

    const currentObject = current as object;
    if (visited.has(currentObject)) continue;
    visited.add(currentObject);

    for (const key of ["message", "errmsg"]) {
      if (isExplicitTransactionUnsupportedMessage(readErrorProperty(currentObject, key))) {
        return true;
      }
    }

    for (const key of ["originalError", "cause", "errorResponse"]) {
      const nested = readErrorProperty(currentObject, key);
      if (nested !== undefined && nested !== currentObject) pending.push(nested);
    }
  }

  return false;
}
