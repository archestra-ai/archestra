"use client";

import {
  type DehydratedState,
  dehydrate,
  hydrate,
  type Query,
  type QueryCacheNotifyEvent,
  type QueryClient,
} from "@tanstack/react-query";

/**
 * Marks a query as safe to keep across a page refresh.
 *
 * Persistence is opt-in per query, never blanket: the snapshot lives in
 * `sessionStorage`, which any script running on the page can read, so only
 * queries whose payload is already rendered on screen and cheap to re-fetch
 * should carry it. Spread it into the query options:
 *
 * ```ts
 * useQuery({ queryKey, queryFn, meta: PERSISTED_QUERY_META });
 * ```
 */
export const PERSISTED_QUERY_META = { persist: true } as const;

/** How long a query stays fresh by default, so SSR data is not refetched. */
export const DEFAULT_STALE_TIME = 60 * 1_000;

/**
 * `staleTime` for a persisted list that a mutation elsewhere on the page can
 * outdate: fresh only while it still holds the server's own seed.
 *
 * `refetchOnMount: "always"` revalidates a restored snapshot when the query
 * mounts, but not when an already-mounted query switches keys: TanStack Query
 * then fetches only stale data. A list whose key settles after hydration
 * (the Agents and MCP Gateways tables learn which automatic pins to leave out
 * a moment later) would otherwise show a snapshot saved mid-mutation — a row
 * that was pinned just before the reload, still listed under its tile.
 */
export function seedOnlyStaleTime(
  seed: unknown,
): (query: { state: { data: unknown } }) => number {
  return (query) =>
    seed !== undefined && query.state.data === seed ? DEFAULT_STALE_TIME : 0;
}

/**
 * Bounded retry for the shell/bootstrap queries the new-chat composer cannot
 * draw without — the agent roster and the model catalog. The app-wide default
 * is `retry: false`, so without this a single transient fetch failure of either
 * strands the composer on its "Select agent" / "Select model" placeholders with
 * no default selected: the new-chat screen stays mounted, so nothing refetches
 * until the user navigates away and back (T-1317). These are idempotent GETs,
 * so retrying a transient failure a few times is safe.
 */
export const BOOTSTRAP_QUERY_RETRY = (failureCount: number): boolean =>
  failureCount < 3;

/**
 * Restore the previous snapshot into `client`.
 *
 * Call this once on the client after mount. Queries already in flight keep
 * their `fetchStatus`, so a restored page paints last-known data immediately
 * and swaps in the fresh response in place when it lands.
 */
export function restorePersistedQueryCache(client: QueryClient): void {
  const snapshot = readSnapshot();
  if (!snapshot) return;
  // A query that already holds data got it from this page: the document's
  // server seed, or a read since mount. The snapshot is older than that
  // whatever the clocks say, so it never replaces such a value.
  const cache = client.getQueryCache();
  hydrate(client, {
    ...snapshot.state,
    queries: snapshot.state.queries.filter(
      (query) =>
        cache.find({ queryKey: query.queryKey, exact: true })?.state.data ===
        undefined,
    ),
  });
}

/**
 * Mirror `client`'s persistable queries into storage until the returned
 * function is called. Writes are debounced: a page settling in fires dozens of
 * cache events, and only the final one matters.
 *
 * Only an event that changes what the snapshot holds schedules a write.
 * Building it serializes every persisted query on the main thread, and most
 * cache events change nothing in it: a query that is not persisted, a fetch
 * starting, an observer mounting, or a poll that brought back the data the
 * query already had.
 */
export function startPersistingQueryCache(client: QueryClient): () => void {
  if (!isStorageAvailable()) return () => undefined;

  const seenData = new WeakMap<Query, unknown>();
  let timeout: ReturnType<typeof setTimeout> | null = null;
  const unsubscribe = client.getQueryCache().subscribe((event) => {
    if (!changesSnapshot(event, seenData)) return;
    if (timeout) return;
    timeout = setTimeout(() => {
      timeout = null;
      writeSnapshot(client);
    }, WRITE_DEBOUNCE_MS);
  });

  return () => {
    if (timeout) clearTimeout(timeout);
    unsubscribe();
  };
}

/** Save cache evictions before an immediate reload can restore the old snapshot. */
export function flushPersistedQueryCache(client: QueryClient): void {
  writeSnapshot(client);
}

/**
 * Point the snapshot at `scope` — a stable id for "this user in this
 * workspace". A scope that does not match the stored one means the browser is
 * now showing somebody else's data (or the same person's other workspace), so
 * both the snapshot and the live cache are dropped rather than reused.
 */
export function syncPersistedQueryCacheScope(
  client: QueryClient,
  scope: string,
): void {
  if (!isStorageAvailable()) return;
  if (activeScope === scope) return;
  // Only parse what is in storage when the scope has actually moved: this is
  // the cross-load check (module state starts empty on every page load), and
  // the snapshot can be a megabyte.
  const storedScope = readSnapshot()?.scope;
  if (storedScope !== undefined && storedScope !== scope) {
    clearPersistedQueryCache();
    client.clear();
  }
  activeScope = scope;
  writeSnapshot(client);
}

/** Drop the snapshot. Called on sign-out and on a scope change. */
export function clearPersistedQueryCache(): void {
  activeScope = null;
  if (!isStorageAvailable()) return;
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // A storage quota or privacy-mode failure leaves the snapshot in place; it
    // expires on its own and is scope-checked before it is ever reused.
  }
}

// ===========================================================================
// Internals
// ===========================================================================

/**
 * `sessionStorage`, not `localStorage`: the snapshot exists to make a refresh
 * feel instant, and a per-tab store that dies with the tab gives exactly that
 * without leaving an org's data on disk for the next person at the keyboard.
 */
const STORAGE_KEY = "archestra.refresh-cache.v1";
const SNAPSHOT_VERSION = 1;
const MAX_AGE_MS = 6 * 60 * 60 * 1_000;
const MAX_SNAPSHOT_BYTES = 1_500_000;
const MAX_QUERY_BYTES = 300_000;
const WRITE_DEBOUNCE_MS = 500;
/** An unchanged snapshot is written again once it is this old. */
const RENEW_AFTER_MS = 5 * 60 * 1_000;

/**
 * Field names whose *string* values are dropped on the way into storage.
 * Persisted payloads are things the page already renders, but a response can
 * still carry a credential alongside them (the session object quotes its own
 * token), and nothing the UI reads before revalidation needs one.
 *
 * The string check matters: several of these words are also permission
 * resource names, so the permission map contains `apiKey: ["read", …]`.
 * Redacting that would make a restored page look like the user had lost
 * access to API keys until the refetch landed. A credential
 * is a string; a list of allowed actions is not.
 */
const REDACTED_FIELDS = new Set([
  "accessToken",
  "apiKey",
  "clientSecret",
  "idToken",
  "password",
  "privateKey",
  "refreshToken",
  "secret",
  "token",
]);

/**
 * The scope writes are currently filed under, or null while the session is
 * still unresolved. Module state rather than a storage read: the cache emits
 * an event for every query transition, and re-parsing the stored snapshot on
 * each debounced write to recover a string we already know is pure waste.
 * It starts empty on every page load, which is what makes the cross-load
 * comparison in syncPersistedQueryCacheScope meaningful.
 */
let activeScope: string | null = null;

/** When the snapshot was last written, successfully or not. */
let lastWriteAt = 0;

type Snapshot = {
  version: number;
  scope: string;
  savedAt: number;
  state: DehydratedState;
};

function readSnapshot(): Snapshot | null {
  if (!isStorageAvailable()) return null;
  let raw: string | null = null;
  try {
    raw = window.sessionStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;

  let parsed: Snapshot;
  try {
    parsed = JSON.parse(raw) as Snapshot;
  } catch {
    clearPersistedQueryCache();
    return null;
  }

  const isUsable =
    parsed?.version === SNAPSHOT_VERSION &&
    typeof parsed.scope === "string" &&
    typeof parsed.savedAt === "number" &&
    Date.now() - parsed.savedAt < MAX_AGE_MS &&
    Array.isArray(parsed.state?.queries);
  if (!isUsable) {
    clearPersistedQueryCache();
    return null;
  }
  return parsed;
}

/**
 * Whether a cache event can change the next snapshot. `seenData` remembers the
 * data each persisted query last succeeded with: a refetch that returns the
 * same value keeps the same object (structural sharing), so the snapshot
 * already holds it. Such a refetch still renews a snapshot that is getting
 * old, so a tab left open does not lose it to `MAX_AGE_MS`.
 */
function changesSnapshot(
  event: QueryCacheNotifyEvent,
  seenData: WeakMap<Query, unknown>,
): boolean {
  const { query } = event;
  if (query.meta?.persist !== true) return false;
  if (event.type === "removed") return true;
  if (event.type === "added") {
    // A query restored or seeded with data; an empty one has nothing to save.
    seenData.set(query, query.state.data);
    return query.state.data !== undefined;
  }
  if (event.type !== "updated") return false;
  switch (event.action.type) {
    case "fetch":
    case "pause":
    case "continue":
    case "failed":
      return false;
    case "success": {
      const unchanged =
        seenData.has(query) && seenData.get(query) === query.state.data;
      seenData.set(query, query.state.data);
      return !unchanged || Date.now() - lastWriteAt > RENEW_AFTER_MS;
    }
    default:
      return true;
  }
}

function writeSnapshot(client: QueryClient): void {
  // Until the session resolves we do not know whose data this is, so there is
  // nothing safe to file it under.
  if (activeScope === null) return;
  lastWriteAt = Date.now();

  const state = dehydrate(client, {
    shouldDehydrateQuery: (query) =>
      query.state.status === "success" &&
      !query.state.isInvalidated &&
      query.meta?.persist === true,
    shouldDehydrateMutation: () => false,
  });

  const snapshot: Snapshot = {
    version: SNAPSHOT_VERSION,
    scope: activeScope,
    savedAt: Date.now(),
    state: { ...state, queries: withinBudget(state.queries) },
  };

  try {
    window.sessionStorage.setItem(STORAGE_KEY, serialize(snapshot));
  } catch {
    // Out of quota or storage disabled — the app is fully functional without
    // a snapshot, so a failed write is not worth surfacing.
  }
}

/**
 * Keep the snapshot small enough to write and to parse on the next boot.
 * Smallest queries win, so one oversized list cannot crowd out the handful of
 * small shell queries that remove the boot loaders.
 */
function withinBudget(
  queries: DehydratedState["queries"],
): DehydratedState["queries"] {
  const sized = queries
    .map((query) => ({ query, bytes: serialize(query).length }))
    .filter(({ bytes }) => bytes <= MAX_QUERY_BYTES)
    .sort((a, b) => a.bytes - b.bytes);

  const kept: DehydratedState["queries"] = [];
  let total = 0;
  for (const { query, bytes } of sized) {
    if (total + bytes > MAX_SNAPSHOT_BYTES) break;
    total += bytes;
    kept.push(query);
  }
  return kept;
}

function serialize(value: unknown): string {
  return JSON.stringify(value, (key, fieldValue) =>
    REDACTED_FIELDS.has(key) && typeof fieldValue === "string"
      ? undefined
      : fieldValue,
  );
}

function isStorageAvailable(): boolean {
  return typeof window !== "undefined" && !!window.sessionStorage;
}
