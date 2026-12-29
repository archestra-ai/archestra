import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { overrideConfig } from "@/test/config";
import {
  storeFilesOnFilesystem,
  useFilesystemVolume,
} from "@/test/file-storage";
import { useRoomTestApp } from "@/test/room-route-app";

describe("room files", () => {
  const ctx = useRoomTestApp();

  const download = (user: { id: string }, roomId: string, fileId: string) =>
    ctx.app.inject({
      method: "GET",
      url: `/api/rooms/${roomId}/files/${fileId}`,
      headers: ctx.as(user),
    });

  test("a file posted with a message comes back byte for byte to another person in the room", async () => {
    const roomId = await ctx.makeRoom();
    const data = Buffer.from([0, 255, 10, 13, 0, 128, 7]);

    const uploaded = await ctx.upload(ctx.alice, roomId, {
      name: 'отчёт "final".bin',
      data,
    });
    expect(uploaded.statusCode, uploaded.body).toBe(200);
    const file = uploaded.json();
    expect(file).toEqual({
      id: expect.any(String),
      name: 'отчёт "final".bin',
      size: 7,
    });
    const posted = await ctx.post(ctx.alice, roomId, {
      body: "see attached",
      fileIds: [file.id],
    });
    expect(posted.json().files).toEqual([file]);

    const fetched = await download(ctx.bob, roomId, file.id);

    expect(fetched.statusCode).toBe(200);
    expect(fetched.rawPayload.equals(data)).toBe(true);
    // Bytes from another machine: a download, never rendered or sniffed.
    expect(fetched.headers["content-type"]).toBe("application/octet-stream");
    expect(fetched.headers["x-content-type-options"]).toBe("nosniff");
    expect(fetched.headers["content-disposition"]).toBe(
      `attachment; filename="_____ _final_.bin"; filename*=UTF-8''${encodeURIComponent('отчёт "final".bin')}`,
    );
  });

  test("an unattached file is readable only by its uploader, an attached one by everyone in the room", async () => {
    const roomId = await ctx.makeRoom();
    const file = (
      await ctx.upload(ctx.alice, roomId, {
        name: "draft.txt",
        data: Buffer.from("draft"),
      })
    ).json();

    const byAnother = await download(ctx.bob, roomId, file.id);
    const missingFile = await download(ctx.bob, roomId, randomUUID());
    expect(byAnother.statusCode).toBe(404);
    expect(byAnother.json()).toEqual(missingFile.json());
    expect((await download(ctx.alice, roomId, file.id)).statusCode).toBe(200);

    await ctx.post(ctx.alice, roomId, { body: "here", fileIds: [file.id] });

    expect((await download(ctx.bob, roomId, file.id)).statusCode).toBe(200);
  });

  test("nobody else can upload to a private room or fetch its files, in any room they name", async () => {
    const roomId = await ctx.makeRoom({ private: true });
    const bobsRoom = (
      await ctx.app.inject({
        method: "POST",
        url: "/api/rooms",
        headers: ctx.as(ctx.bob),
        payload: { name: "bobs" },
      })
    ).json().id;
    const file = (
      await ctx.upload(ctx.alice, roomId, {
        name: "a.txt",
        data: Buffer.from("a"),
      })
    ).json();
    await ctx.post(ctx.alice, roomId, { body: "here", fileIds: [file.id] });

    const upload = await ctx.upload(ctx.bob, roomId, {
      name: "b.txt",
      data: Buffer.from("b"),
    });
    const fetched = await download(ctx.bob, roomId, file.id);
    // A file is reached only through its own room.
    const throughOwnRoom = await download(ctx.bob, bobsRoom, file.id);

    expect(upload.statusCode).toBe(404);
    expect(fetched.statusCode).toBe(404);
    expect(throughOwnRoom.statusCode).toBe(404);
  });

  test("a message attaches only the poster's own unattached files of that room", async () => {
    const roomId = await ctx.makeRoom();
    const alices = (
      await ctx.upload(ctx.alice, roomId, {
        name: "a.txt",
        data: Buffer.from("a"),
      })
    ).json();

    const someoneElses = await ctx.post(ctx.bob, roomId, {
      body: "taking yours",
      fileIds: [alices.id],
    });
    const unknown = await ctx.post(ctx.alice, roomId, {
      body: "no such file",
      fileIds: [randomUUID()],
    });
    const attached = await ctx.post(ctx.alice, roomId, {
      body: "mine",
      fileIds: [alices.id],
    });
    const attachedTwice = await ctx.post(ctx.alice, roomId, {
      body: "again",
      fileIds: [alices.id],
    });

    expect(someoneElses.statusCode).toBe(400);
    expect(unknown.statusCode).toBe(400);
    // The refused posts wrote nothing: the first accepted one is seq 1.
    expect(attached.json()).toMatchObject({ seq: 1, files: [alices] });
    expect(attachedTwice.statusCode).toBe(400);
  });

  test("a retried upload returns the first file, and a retried post keeps its files", async () => {
    const roomId = await ctx.makeRoom();
    const upload = () =>
      ctx.upload(ctx.alice, roomId, {
        name: "a.txt",
        data: Buffer.from("first"),
        clientRequestId: "r1:0",
      });
    const first = await upload();
    const message = {
      clientRequestId: "r1",
      body: "with a file",
      fileIds: [first.json().id],
    };
    const posted = await ctx.post(ctx.alice, roomId, message);

    // The whole command runs again: the upload, then the post.
    const retriedUpload = await upload();
    const retriedPost = await ctx.post(ctx.alice, roomId, message);

    expect(retriedUpload.statusCode, retriedUpload.body).toBe(200);
    expect(retriedUpload.json()).toEqual(first.json());
    expect(retriedPost.statusCode, retriedPost.body).toBe(200);
    expect(retriedPost.json()).toEqual(posted.json());
    expect(
      await db
        .select({ id: schema.roomFilesTable.id })
        .from(schema.roomFilesTable),
    ).toEqual([{ id: first.json().id }]);
  });

  test("the next upload drops the room's files nobody attached for a day", async () => {
    const roomId = await ctx.makeRoom();
    const [stale, attached, fresh] = await Promise.all(
      ["stale.txt", "attached.txt", "fresh.txt"].map(async (name) =>
        (
          await ctx.upload(ctx.alice, roomId, {
            name,
            data: Buffer.from(name),
          })
        ).json(),
      ),
    );
    await ctx.post(ctx.alice, roomId, {
      body: "keep this one",
      fileIds: [attached.id],
    });
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    for (const file of [stale, attached]) {
      await db
        .update(schema.roomFilesTable)
        .set({ createdAt: twoDaysAgo })
        .where(eq(schema.roomFilesTable.id, file.id));
    }

    await ctx.upload(ctx.alice, roomId, {
      name: "next.txt",
      data: Buffer.from("next"),
    });

    expect((await download(ctx.alice, roomId, stale.id)).statusCode).toBe(404);
    expect((await download(ctx.alice, roomId, attached.id)).statusCode).toBe(
      200,
    );
    expect((await download(ctx.alice, roomId, fresh.id)).statusCode).toBe(200);
  });

  test("an empty file is a file", async () => {
    const roomId = await ctx.makeRoom();

    const uploaded = await ctx.upload(ctx.alice, roomId, {
      name: "empty.txt",
      data: Buffer.alloc(0),
    });

    expect(uploaded.statusCode, uploaded.body).toBe(200);
    expect(uploaded.json()).toMatchObject({ name: "empty.txt", size: 0 });
    const fetched = await download(ctx.alice, roomId, uploaded.json().id);
    expect(fetched.statusCode).toBe(200);
    expect(fetched.rawPayload).toHaveLength(0);
  });

  test("refuses a body that is not raw bytes", async () => {
    const roomId = await ctx.makeRoom();

    const response = await ctx.app.inject({
      method: "PUT",
      url: `/api/rooms/${roomId}/files?name=a.json&clientRequestId=r1:0`,
      headers: ctx.as(ctx.alice),
      payload: { not: "bytes" },
    });

    expect(response.statusCode).toBe(415);
  });
});

describe("room file size cap", () => {
  overrideConfig({ rooms: { maxFileBytes: 16 } });
  const ctx = useRoomTestApp();

  test("answers 413 for a file over ARCHESTRA_ROOMS_MAX_FILE_BYTES and stores nothing", async () => {
    const roomId = await ctx.makeRoom();

    const atTheCap = await ctx.upload(ctx.alice, roomId, {
      name: "fits.bin",
      data: Buffer.alloc(16, 1),
    });
    const overTheCap = await ctx.upload(ctx.alice, roomId, {
      name: "too-big.bin",
      data: Buffer.alloc(17, 1),
    });

    expect(atTheCap.statusCode, atTheCap.body).toBe(200);
    expect(overTheCap.statusCode).toBe(413);
    expect(
      await db
        .select({ name: schema.roomFilesTable.name })
        .from(schema.roomFilesTable),
    ).toEqual([{ name: "fits.bin" }]);
  });
});

describe("room files in a blob provider", () => {
  const ctx = useRoomTestApp();
  let volume: string;
  let restoreVolume: () => void;

  beforeEach(async () => {
    volume = await fs.mkdtemp(path.join(os.tmpdir(), "room-files-"));
    restoreVolume = useFilesystemVolume(volume);
    await storeFilesOnFilesystem({ organizationId: ctx.organizationId });
  });
  afterEach(async () => {
    restoreVolume();
    await fs.rm(volume, { recursive: true, force: true });
  });

  /** The room's stored objects, as paths under its folder. */
  async function storedObjects(roomId: string): Promise<string[]> {
    const folder = path.join(volume, ctx.organizationId, ".room-files", roomId);
    try {
      return await fs.readdir(folder);
    } catch {
      return [];
    }
  }

  test("an upload goes to the organization's blob provider and comes back byte for byte", async () => {
    const roomId = await ctx.makeRoom();
    const data = Buffer.from([0, 255, 10, 13, 0, 128, 7]);

    const uploaded = await ctx.upload(ctx.alice, roomId, {
      name: "trace.bin",
      data,
    });
    expect(uploaded.statusCode, uploaded.body).toBe(200);
    const [row] = await db
      .select({
        storageProvider: schema.roomFilesTable.storageProvider,
        data: schema.roomFilesTable.data,
      })
      .from(schema.roomFilesTable);
    expect(row).toEqual({ storageProvider: "blob_provider", data: null });
    expect(await storedObjects(roomId)).toHaveLength(1);

    const fetched = await ctx.app.inject({
      method: "GET",
      url: `/api/rooms/${roomId}/files/${uploaded.json().id}`,
      headers: ctx.as(ctx.alice),
    });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.rawPayload.equals(data)).toBe(true);
  });

  test("a retried upload stores its bytes once", async () => {
    const roomId = await ctx.makeRoom();
    const clientRequestId = randomUUID();
    const first = await ctx.upload(ctx.alice, roomId, {
      name: "a.txt",
      data: Buffer.from("a"),
      clientRequestId,
    });
    const retried = await ctx.upload(ctx.alice, roomId, {
      name: "a.txt",
      data: Buffer.from("a"),
      clientRequestId,
    });

    expect(retried.json().id).toBe(first.json().id);
    expect(await storedObjects(roomId)).toHaveLength(1);
  });

  test("dropping a stale upload removes its bytes", async () => {
    const roomId = await ctx.makeRoom();
    const stale = (
      await ctx.upload(ctx.alice, roomId, {
        name: "stale.txt",
        data: Buffer.from("stale"),
      })
    ).json();
    await db
      .update(schema.roomFilesTable)
      .set({ createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) })
      .where(eq(schema.roomFilesTable.id, stale.id));

    await ctx.upload(ctx.alice, roomId, {
      name: "next.txt",
      data: Buffer.from("next"),
    });

    expect(await storedObjects(roomId)).toHaveLength(1);
  });

  test("deleting the room removes its files' bytes", async () => {
    const roomId = await ctx.makeRoom();
    await ctx.upload(ctx.alice, roomId, {
      name: "a.txt",
      data: Buffer.from("a"),
    });
    expect(await storedObjects(roomId)).toHaveLength(1);

    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: `/api/rooms/${roomId}`,
      headers: ctx.as(ctx.alice),
    });

    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(await storedObjects(roomId)).toEqual([]);
  });
});
