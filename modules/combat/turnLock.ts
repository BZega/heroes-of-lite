let pending: Promise<void> = Promise.resolve();

/** Serialize GM operations which read or change the current phase and actions. */
export function withTurnLock<T>(operation: () => Promise<T>): Promise<T> {
  const result = pending.then(operation);
  pending = result.then(() => undefined, () => undefined);
  return result;
}
