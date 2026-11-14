let current: Promise<void> = Promise.resolve();

/** Serialize catalog and detail mutations so both writers never race. */
export async function withPaxDeiItemSyncLock<T>(operation: () => Promise<T>): Promise<T> {
  const previous = current;
  let release!: () => void;
  current = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}
