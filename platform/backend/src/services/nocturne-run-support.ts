/**
 * A run failure whose message people read: plain, and free of session text
 * and secrets. Any other error fails the run with only its name and code.
 */
export class NocturneRunError extends Error {}

/**
 * What a run failed by an error it did not expect says: the error's name and
 * code, never its message, which may quote session data or a secret.
 */
export function unexpectedFailure(error: unknown): string {
  const said = [errorName(error), errorCode(error)].filter(
    (part) => part !== undefined,
  );
  return said.length > 0
    ? `The run failed unexpectedly (${said.join(", ")})`
    : "The run failed unexpectedly";
}

/** The error's name (its type when it is no `Error`), when it is a plain token. */
export function errorName(error: unknown): string | undefined {
  return plainToken(error instanceof Error ? error.name : typeof error);
}

/** The error's string `code`, when it is a plain token. */
export function errorCode(error: unknown): string | undefined {
  return plainToken((error as { code?: unknown } | null)?.code);
}

/**
 * `save` run one after the other, each with the state as it is then, so the
 * last one written is the newest.
 */
export function serialized(save: () => Promise<void>): () => Promise<void> {
  const queue = writeQueue();
  return () => queue(save);
}

/** Runs the writes it is given one after the other, whichever failed before. */
export function writeQueue(): (write: () => Promise<void>) => Promise<void> {
  let last: Promise<void> = Promise.resolve();
  return (write) => {
    last = last.catch(() => {}).then(write);
    return last;
  };
}

/** A name or code that cannot carry session text or a secret. */
function plainToken(part: unknown): string | undefined {
  return typeof part === "string" && /^[A-Za-z0-9_.-]{1,60}$/.test(part)
    ? part
    : undefined;
}
