import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useFilesystemVolume } from "@/test/file-storage";
import { BlobAlreadyExistsError } from "./blob-provider";
import { FilesystemBlobProvider } from "./filesystem-blob-provider";

describe("FilesystemBlobProvider", () => {
  let volume: string;
  let outside: string;
  let restoreVolume: () => void;

  beforeEach(async () => {
    // realpath: macOS's tmpdir is itself a symlink.
    volume = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "fs-volume-")),
    );
    outside = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "fs-outside-")),
    );
    restoreVolume = useFilesystemVolume(volume);
  });
  afterEach(async () => {
    restoreVolume();
    await fs.rm(volume, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  const provider = (
    keyPrefix = "files",
    organizationId = "org-a",
    scope: "organization" | "volume" = "organization",
  ) =>
    new FilesystemBlobProvider({
      organizationId,
      config: { type: "filesystem", keyPrefix, scope },
    });

  test("writes, reads, lists and deletes in its organization's folder", async () => {
    const store = provider();
    const { key } = await store.put({
      key: "a/b.txt",
      body: "hello",
      contentType: "text/plain",
    });

    expect(
      await fs.readFile(
        path.join(volume, "org-a", "files", "a", "b.txt"),
        "utf8",
      ),
    ).toBe("hello");
    expect((await store.get(key)).toString()).toBe("hello");
    expect((await store.list("a")).map((object) => object.name)).toEqual([
      "b.txt",
    ]);

    await store.delete(key);
    await store.delete(key);
    expect(await store.list("a")).toEqual([]);
  });

  test("organizations with the same folder never see each other's files", async () => {
    const a = provider("shared", "org-a");
    const b = provider("shared", "org-b");
    await a.put({ key: "p/a.txt", body: "a", contentType: "text/plain" });

    expect(await b.list("p")).toEqual([]);
    await b.put({ key: "p/a.txt", body: "b", contentType: "text/plain" });
    expect(
      await fs.readFile(
        path.join(volume, "org-a", "shared", "p", "a.txt"),
        "utf8",
      ),
    ).toBe("a");
    expect(
      await fs.readFile(
        path.join(volume, "org-b", "shared", "p", "a.txt"),
        "utf8",
      ),
    ).toBe("b");
  });

  test("the provider created from the deprecated variables writes at the volume's top", async () => {
    await provider("", "org-a", "volume").put({
      key: "u/a.txt",
      body: "x",
      contentType: "text/plain",
    });
    expect(await fs.readFile(path.join(volume, "u", "a.txt"), "utf8")).toBe(
      "x",
    );
  });

  test("without a volume, nothing is written and nothing looks deleted", async () => {
    const store = provider();
    const { key } = await store.put({
      key: "a.txt",
      body: "x",
      contentType: "text/plain",
    });
    await fs.rm(volume, { recursive: true, force: true });

    await expect(store.testConnection()).rejects.toThrow(
      "No volume is mounted",
    );
    // The volume's directory is not created on the pod's own disk.
    await expect(fs.stat(volume)).rejects.toMatchObject({ code: "ENOENT" });
    // Reads, deletes and listings fail instead of reporting the file gone, so
    // a purge on a pod without the mount does not drop the rows.
    await expect(store.get(key)).rejects.toThrow("No volume is mounted");
    await expect(store.delete(key)).rejects.toThrow("No volume is mounted");
    await expect(store.list("")).rejects.toThrow("No volume is mounted");
    expect(store.describeError(await store.get(key).catch((e) => e))).toContain(
      `No volume is mounted at "${volume}"`,
    );
  });

  test("an exclusive write does not replace an existing file", async () => {
    const store = provider();
    await store.put({ key: "a.txt", body: "first", contentType: "text/plain" });

    await expect(
      store.put({
        key: "a.txt",
        body: "second",
        contentType: "text/plain",
        ifAbsent: true,
      }),
    ).rejects.toBeInstanceOf(BlobAlreadyExistsError);
    expect(
      await fs.readFile(path.join(volume, "org-a", "files", "a.txt"), "utf8"),
    ).toBe("first");
  });

  test("a key or folder that climbs out of its folder is not written", async () => {
    // The volume sits next to `outside` in the temp directory, so an escape
    // would land in one of them.
    const parent = path.dirname(volume);
    await expect(
      provider().put({
        key: "../../escaped.txt",
        body: "x",
        contentType: "text/plain",
      }),
    ).rejects.toThrow();
    await expect(
      provider().put({
        key: "../../org-b/files/planted.txt",
        body: "x",
        contentType: "text/plain",
      }),
    ).rejects.toThrow();
    await expect(
      provider(`../../${path.basename(outside)}`).put({
        key: "escaped.txt",
        body: "x",
        contentType: "text/plain",
      }),
    ).rejects.toThrow();
    await expect(
      fs.stat(path.join(parent, "escaped.txt")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readdir(outside)).toEqual([]);
    expect(await fs.readdir(volume)).toEqual([]);
  });

  test("a symlink on the volume does not lead reads or writes outside it", async () => {
    const store = provider();
    await store.put({ key: "seed.txt", body: "x", contentType: "text/plain" });
    const folder = path.join(volume, "org-a", "files");
    await fs.writeFile(path.join(outside, "secret.txt"), "secret");
    await fs.symlink(outside, path.join(folder, "link"));
    await fs.symlink(
      path.join(outside, "secret.txt"),
      path.join(folder, "leak.txt"),
    );

    await expect(
      store.put({
        key: "link/planted.txt",
        body: "x",
        contentType: "text/plain",
      }),
    ).rejects.toThrow();
    // A folder that does not exist yet behind the link is not created either.
    await expect(
      store.put({
        key: "link/new/planted.txt",
        body: "x",
        contentType: "text/plain",
      }),
    ).rejects.toThrow();
    await expect(store.get(store.keyFor("leak.txt"))).rejects.toThrow();
    await expect(store.get(store.keyFor("link/secret.txt"))).rejects.toThrow();
    expect(await fs.readdir(outside)).toEqual(["secret.txt"]);
  });

  test("the connection test leaves nothing behind", async () => {
    await provider().testConnection();
    expect(await fs.readdir(path.join(volume, "org-a", "files"))).toEqual([]);
  });
});
