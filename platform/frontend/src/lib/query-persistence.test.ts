import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearPersistedQueryCache,
  PERSISTED_QUERY_META,
  restorePersistedQueryCache,
  startPersistingQueryCache,
  syncPersistedQueryCacheScope,
} from "./query-persistence";

const STORAGE_KEY = "archestra.refresh-cache.v1";

function makeClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

async function seed(
  client: QueryClient,
  queryKey: unknown[],
  data: unknown,
  persist: boolean,
) {
  await client.fetchQuery({
    queryKey,
    queryFn: async () => data,
    meta: persist ? PERSISTED_QUERY_META : undefined,
  });
}

/** Force the debounced writer to flush. */
async function flushWrites() {
  await vi.advanceTimersByTimeAsync(600);
}

describe("query persistence", () => {
  let client: QueryClient;
  let stop: () => void;

  beforeEach(() => {
    // Only the clock that drives the write debounce is faked; `Date` stays
    // real so snapshot age checks behave as in the browser.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // Also resets the module's notion of the active scope, so one test's
    // scope cannot leak into the next.
    clearPersistedQueryCache();
    window.sessionStorage.clear();
    client = makeClient();
    stop = startPersistingQueryCache(client);
  });

  afterEach(() => {
    stop();
    client.clear();
    window.sessionStorage.clear();
    vi.useRealTimers();
  });

  it("restores only the queries that opted in", async () => {
    await seed(client, ["shell"], { name: "Acme" }, true);
    await seed(client, ["volatile"], { rows: [1, 2, 3] }, false);
    syncPersistedQueryCacheScope(client, "user-1:org-1");
    await flushWrites();

    const restored = makeClient();
    restorePersistedQueryCache(restored);

    expect(restored.getQueryData(["shell"])).toEqual({ name: "Acme" });
    expect(restored.getQueryData(["volatile"])).toBeUndefined();
  });

  it("does not persist invalidated data before it has been refetched", async () => {
    await seed(
      client,
      ["agents", "list"],
      { data: [{ name: "Before" }] },
      true,
    );
    await seed(client, ["shell"], { name: "Unchanged" }, true);
    syncPersistedQueryCacheScope(client, "user-1:org-1");
    await client.invalidateQueries({ queryKey: ["agents"] });
    await flushWrites();

    const restored = makeClient();
    restorePersistedQueryCache(restored);
    expect(restored.getQueryData(["agents", "list"])).toBeUndefined();
    expect(restored.getQueryData(["shell"])).toEqual({ name: "Unchanged" });
    restored.clear();
  });

  it("keeps credentials out of the snapshot", async () => {
    await seed(
      client,
      ["session"],
      { user: { email: "person@example.com" }, session: { token: "s3cret" } },
      true,
    );
    syncPersistedQueryCacheScope(client, "user-1:org-1");
    await flushWrites();

    const raw = window.sessionStorage.getItem(STORAGE_KEY) ?? "";
    expect(raw).toContain("person@example.com");
    expect(raw).not.toContain("s3cret");
  });

  it("keeps permission resources whose names collide with credential fields", async () => {
    await seed(
      client,
      ["permissions"],
      { secret: ["read", "create"], apiKey: ["read"], token: ["read"] },
      true,
    );
    syncPersistedQueryCacheScope(client, "user-1:org-1");
    await flushWrites();

    const restored = makeClient();
    restorePersistedQueryCache(restored);

    expect(restored.getQueryData(["permissions"])).toEqual({
      secret: ["read", "create"],
      apiKey: ["read"],
      token: ["read"],
    });
  });

  it("drops the snapshot when the same browser switches user or workspace", async () => {
    await seed(client, ["shell"], { name: "Acme" }, true);
    syncPersistedQueryCacheScope(client, "user-1:org-1");
    await flushWrites();

    syncPersistedQueryCacheScope(client, "user-2:org-1");
    const restored = makeClient();
    restorePersistedQueryCache(restored);
    expect(restored.getQueryData(["shell"])).toBeUndefined();
  });

  it("keeps the snapshot when the scope is unchanged", async () => {
    await seed(client, ["shell"], { name: "Acme" }, true);
    syncPersistedQueryCacheScope(client, "user-1:org-1");
    await flushWrites();

    syncPersistedQueryCacheScope(client, "user-1:org-1");
    const restored = makeClient();
    restorePersistedQueryCache(restored);
    expect(restored.getQueryData(["shell"])).toEqual({ name: "Acme" });
  });

  it("leaves nothing behind on sign-out", async () => {
    await seed(client, ["shell"], { name: "Acme" }, true);
    syncPersistedQueryCacheScope(client, "user-1:org-1");
    await flushWrites();

    clearPersistedQueryCache();

    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
    const restored = makeClient();
    restorePersistedQueryCache(restored);
    expect(restored.getQueryData(["shell"])).toBeUndefined();
  });

  it("ignores a snapshot written by an older format", async () => {
    window.sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        version: 0,
        scope: "user-1:org-1",
        savedAt: Date.now(),
        state: { queries: [], mutations: [] },
      }),
    );

    const restored = makeClient();
    restorePersistedQueryCache(restored);
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("writes nothing until the scope is known", async () => {
    await seed(client, ["shell"], { name: "Acme" }, true);
    await flushWrites();

    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("never replaces a value the page already holds with the snapshot", async () => {
    await seed(client, ["shell"], { name: "Stale" }, true);
    syncPersistedQueryCacheScope(client, "user-1:org-1");
    await flushWrites();

    const restored = makeClient();
    // The document's server seed, stamped by a clock that runs behind the
    // one that wrote the snapshot.
    restored.setQueryData(
      ["shell"],
      { name: "Seeded" },
      { updatedAt: Date.now() - 60_000 },
    );
    restorePersistedQueryCache(restored);

    expect(restored.getQueryData(["shell"])).toEqual({ name: "Seeded" });
  });

  it("leaves a fetch in flight free to replace the restored value", async () => {
    await seed(client, ["shell"], { name: "Stale" }, true);
    syncPersistedQueryCacheScope(client, "user-1:org-1");
    await flushWrites();

    const restored = makeClient();
    const inFlight = restored.fetchQuery({
      queryKey: ["shell"],
      queryFn: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { name: "Fresh" };
      },
      meta: PERSISTED_QUERY_META,
    });

    restorePersistedQueryCache(restored);
    expect(restored.getQueryData(["shell"])).toEqual({ name: "Stale" });

    await vi.advanceTimersByTimeAsync(20);
    await inFlight;
    expect(restored.getQueryData(["shell"])).toEqual({ name: "Fresh" });
  });

  describe("when the snapshot is written", () => {
    /** Storage writes from here on; a spy keeps earlier tests' calls. */
    function countWrites() {
      return vi.spyOn(Storage.prototype, "setItem").mockClear();
    }

    it("is left alone by a query that did not opt in", async () => {
      syncPersistedQueryCacheScope(client, "user-1:org-1");
      await seed(client, ["shell"], { name: "Shell" }, true);
      await flushWrites();
      const writes = countWrites();

      await seed(client, ["rows"], [1, 2, 3], false);
      await flushWrites();

      expect(writes).not.toHaveBeenCalled();
    });

    it("is left alone by a poll that brings back the same data", async () => {
      syncPersistedQueryCacheScope(client, "user-1:org-1");
      await seed(client, ["shell"], { name: "Shell" }, true);
      await flushWrites();
      const writes = countWrites();

      await client.refetchQueries({ queryKey: ["shell"] });
      await flushWrites();

      expect(writes).not.toHaveBeenCalled();
    });

    it("is rewritten when a persisted query's data changes", async () => {
      syncPersistedQueryCacheScope(client, "user-1:org-1");
      await seed(client, ["shell"], { name: "Shell" }, true);
      await flushWrites();
      const writes = countWrites();

      client.setQueryData(["shell"], { name: "Renamed" });
      await flushWrites();

      expect(writes).toHaveBeenCalledTimes(1);
      const restored = makeClient();
      restorePersistedQueryCache(restored);
      expect(restored.getQueryData(["shell"])).toEqual({ name: "Renamed" });
    });
  });
});
