import { vi } from "vitest";
import SecretModel from "@/models/secret";
import { describe, expect, test } from "@/test";
import { DbSecretsManager } from "./db";

describe("DbSecretsManager", () => {
  test("concurrent cache misses share a database read", async ({
    makeSecret,
  }) => {
    const secret = await makeSecret({ secret: { token: "synthetic-token" } });
    const manager = new DbSecretsManager();
    const reads = vi.spyOn(SecretModel, "findById");
    try {
      const results = await Promise.all(
        Array.from({ length: 10 }, () => manager.getSecret(secret.id)),
      );
      expect(results).toHaveLength(10);
      expect(
        results.every((result) => result?.secret.token === "synthetic-token"),
      ).toBe(true);
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore();
    }
  });

  test("getSecrets reads cache misses in one query and caches them", async ({
    makeSecret,
  }) => {
    const first = await makeSecret({ secret: { token: "first" } });
    const second = await makeSecret({ secret: { token: "second" } });
    const cached = await makeSecret({ secret: { token: "cached" } });
    const manager = new DbSecretsManager();
    await manager.getSecret(cached.id);
    const batchReads = vi.spyOn(SecretModel, "findByIds");
    const singleReads = vi.spyOn(SecretModel, "findById");
    try {
      const secrets = await manager.getSecrets([
        first.id,
        second.id,
        cached.id,
        first.id,
        "00000000-0000-4000-8000-000000000000",
      ]);
      expect(
        Object.fromEntries(
          [...secrets].map(([id, secret]) => [id, secret.secret.token]),
        ),
      ).toEqual({
        [first.id]: "first",
        [second.id]: "second",
        [cached.id]: "cached",
      });
      expect(batchReads).toHaveBeenCalledTimes(1);
      expect(batchReads.mock.calls[0][0].sort()).toEqual(
        [first.id, second.id, "00000000-0000-4000-8000-000000000000"].sort(),
      );

      // The batch populated the cache for later single reads.
      expect((await manager.getSecret(second.id))?.secret).toEqual({
        token: "second",
      });
      expect(singleReads).not.toHaveBeenCalled();
    } finally {
      batchReads.mockRestore();
      singleReads.mockRestore();
    }
  });

  test("fresh reads bypass in-flight reads and observe a later rotation", async ({
    makeSecret,
  }) => {
    const secret = await makeSecret({ secret: { token: "before" } });
    const manager = new DbSecretsManager();
    const reads = vi.spyOn(SecretModel, "findById");
    try {
      await Promise.all([
        manager.getSecret(secret.id, { skipCache: true }),
        manager.getSecret(secret.id, { skipCache: true }),
      ]);
      expect(reads).toHaveBeenCalledTimes(2);
      await SecretModel.update(secret.id, { secret: { token: "after" } });
      expect(
        (await manager.getSecret(secret.id, { skipCache: true }))?.secret,
      ).toEqual({ token: "after" });
      expect((await manager.getSecret(secret.id))?.secret).toEqual({
        token: "after",
      });
      expect(reads).toHaveBeenCalledTimes(3);
    } finally {
      reads.mockRestore();
    }
  });

  test("a fresh read that finishes after a write does not publish the row it read", async ({
    makeSecret,
  }) => {
    const secret = await makeSecret({ secret: { token: "before" } });
    const manager = new DbSecretsManager();
    const realFindById = SecretModel.findById.bind(SecretModel);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The read queries first and returns only after the gate opens, with the
    // write landing in between: the order a reconnect on this process takes
    // while another request re-reads the same secret.
    const reads = vi
      .spyOn(SecretModel, "findById")
      .mockImplementationOnce(async (id, tx) => {
        const row = await realFindById(id, tx);
        await gate;
        return row;
      });
    try {
      const inFlight = manager.getSecret(secret.id, { skipCache: true });
      await manager.updateSecret(secret.id, { token: "after" });
      release();
      expect((await inFlight)?.secret).toEqual({ token: "before" });
      expect((await manager.getSecret(secret.id))?.secret).toEqual({
        token: "after",
      });
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore();
    }
  });

  test("connectivity check returns the stored secret count", async () => {
    const manager = new DbSecretsManager();
    expect(await manager.checkConnectivity()).toEqual({ secretCount: 0 });

    await SecretModel.create({ name: "first", secret: { value: "one" } });
    await SecretModel.create({ name: "second", secret: { value: "two" } });

    expect(await manager.checkConnectivity()).toEqual({ secretCount: 2 });
  });

  test("caches secret lookups and invalidates on update", async ({
    makeSecret,
  }) => {
    const createdSecret = await makeSecret({
      secret: { access_token: "initial-token" },
    });
    const manager = new DbSecretsManager();
    const findByIdSpy = vi.spyOn(SecretModel, "findById");

    const firstSecret = await manager.getSecret(createdSecret.id);
    const secondSecret = await manager.getSecret(createdSecret.id);

    expect(firstSecret?.secret).toEqual({ access_token: "initial-token" });
    expect(secondSecret?.secret).toEqual({ access_token: "initial-token" });
    expect(findByIdSpy).toHaveBeenCalledTimes(1);

    await manager.updateSecret(createdSecret.id, {
      access_token: "updated-token",
    });
    const updatedSecret = await manager.getSecret(createdSecret.id);

    expect(updatedSecret?.secret).toEqual({ access_token: "updated-token" });
    expect(findByIdSpy).toHaveBeenCalledTimes(1);

    findByIdSpy.mockRestore();
  });

  test("skipCache sees a rotation this process never handled", async ({
    makeSecret,
  }) => {
    const createdSecret = await makeSecret({
      secret: { access_token: "initial-token" },
    });
    const manager = new DbSecretsManager();
    await manager.getSecret(createdSecret.id);

    // The write another replica made: this process's cache knows nothing of
    // it, and would keep serving the retired value for the rest of the TTL.
    await SecretModel.update(createdSecret.id, {
      secret: { access_token: "rotated-elsewhere" },
    });

    expect((await manager.getSecret(createdSecret.id))?.secret).toEqual({
      access_token: "initial-token",
    });
    expect(
      (await manager.getSecret(createdSecret.id, { skipCache: true }))?.secret,
    ).toEqual({ access_token: "rotated-elsewhere" });
    // The fresh row replaces the stale entry, so later cached readers benefit.
    expect((await manager.getSecret(createdSecret.id))?.secret).toEqual({
      access_token: "rotated-elsewhere",
    });
  });

  test("invalidates cached secrets on delete", async ({ makeSecret }) => {
    const createdSecret = await makeSecret({
      secret: { access_token: "delete-token" },
    });
    const manager = new DbSecretsManager();
    const findByIdSpy = vi.spyOn(SecretModel, "findById");

    expect(await manager.getSecret(createdSecret.id)).not.toBeNull();
    await manager.deleteSecret(createdSecret.id);
    expect(await manager.getSecret(createdSecret.id)).toBeNull();
    expect(findByIdSpy).toHaveBeenCalledTimes(2);

    findByIdSpy.mockRestore();
  });
});
