/**
 * A run failure whose message people read: plain, and free of session text
 * and secrets. Any other error fails the run with only its name and code.
 */
export class DreamerRunError extends Error {}

/**
 * What a run failed by an error it did not expect says: the error's name and
 * code, never its message, which may quote session data or a secret.
 */
export function unexpectedFailure(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  const code = (error as { code?: unknown } | null)?.code;
  const said = [name, code].filter(
    (part): part is string =>
      typeof part === "string" && /^[A-Za-z0-9_.-]{1,60}$/.test(part),
  );
  return said.length > 0
    ? `The run failed unexpectedly (${said.join(", ")})`
    : "The run failed unexpectedly";
}

/**
 * `save` run one after the other, each with the state as it is then, so the
 * last one written is the newest.
 */
export function serialized(save: () => Promise<void>): () => Promise<void> {
  let saving: Promise<void> = Promise.resolve();
  return () => {
    saving = saving.catch(() => {}).then(save);
    return saving;
  };
}

/** Run `fn` over `items`, at most `limit` at once. */
export async function eachLimited<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
}
