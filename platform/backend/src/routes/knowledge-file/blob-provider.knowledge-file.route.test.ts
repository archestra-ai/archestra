import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import db, { schema } from "@/database";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { blobProviderService } from "@/services/blob-provider";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import {
  storeFilesOnFilesystem,
  useFilesystemVolume,
} from "@/test/file-storage";
import type { User } from "@/types";
import routes from "./knowledge-file.routes";

describe("knowledge files in a blob provider", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;
  let knowledgeBaseId: string;
  let volume: string;
  let restoreVolume: () => void;
  let blobProviderId: string;

  beforeEach(
    async ({ makeOrganization, makeUser, makeMember, makeKnowledgeBase }) => {
      organizationId = (await makeOrganization()).id;
      user = await makeUser();
      await makeMember(user.id, organizationId);
      knowledgeBaseId = (
        await makeKnowledgeBase(organizationId, {
          createdBy: user.id,
          name: "Policies",
          access: "org",
        })
      ).id;
      volume = await fs.mkdtemp(path.join(os.tmpdir(), "knowledge-files-"));
      restoreVolume = useFilesystemVolume(volume);
      blobProviderId = (await storeFilesOnFilesystem({ organizationId })).id;
      app = createFastifyInstance();
      app.addHook("onRequest", async (request) => {
        Object.assign(request, { user, organizationId });
      });
      await app.register(routes);
    },
  );
  afterEach(async () => {
    await app.close();
    restoreVolume();
    await fs.rm(volume, { recursive: true, force: true });
  });

  /** Every stored object of a file, as paths under its folder. */
  async function storedObjects(fileId: string): Promise<string[]> {
    const folder = path.join(
      volume,
      organizationId,
      ".knowledge-files",
      fileId,
    );
    try {
      return await fs.readdir(folder);
    } catch {
      return [];
    }
  }

  const upload = (content: string, filename = "policy.txt") =>
    app.inject({
      method: "POST",
      url: "/api/knowledge-files",
      payload: {
        filename,
        mimeType: "text/plain",
        content: Buffer.from(content).toString("base64"),
      },
    });

  const content = (fileId: string) =>
    app.inject({
      method: "GET",
      url: `/api/knowledge-files/${fileId}/content`,
    });

  test("an upload goes to the organization's blob provider, is read back, and goes with the file", async () => {
    const uploaded = await upload("Data is stored in eu-west-1.");
    expect(uploaded.statusCode, uploaded.body).toBe(200);
    const fileId = uploaded.json().id;
    const [row] = await db
      .select({
        storageProvider: schema.kbFilesTable.storageProvider,
        data: schema.kbFilesTable.data,
      })
      .from(schema.kbFilesTable);
    expect(row).toEqual({ storageProvider: "blob_provider", data: null });
    expect(await storedObjects(fileId)).toHaveLength(1);

    const read = await content(fileId);
    expect(read.statusCode).toBe(200);
    expect(read.body).toBe("Data is stored in eu-west-1.");

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/knowledge-files/${fileId}`,
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(await storedObjects(fileId)).toEqual([]);
  });

  test("a refused upload leaves no bytes behind", async () => {
    await upload("first");

    const duplicate = await upload("second");

    expect(duplicate.statusCode).toBe(409);
    const folders = await fs.readdir(
      path.join(volume, organizationId, ".knowledge-files"),
    );
    expect(folders).toHaveLength(1);
  });

  test("replacing a file's content stores the new bytes and removes the old", async () => {
    const id = randomUUID();
    const put = (text: string) =>
      app.inject({
        method: "PUT",
        url: `/api/knowledge-files/${id}/content`,
        payload: {
          filename: "market.md",
          mimeType: "text/markdown",
          content: Buffer.from(text).toString("base64"),
          knowledgeBaseId,
        },
      });

    const created = await put("First market report");
    expect(created.statusCode, created.body).toBe(200);
    const [first] = await storedObjects(id);
    const replaced = await put("Second market report");
    expect(replaced.statusCode, replaced.body).toBe(200);

    const objects = await storedObjects(id);
    expect(objects).toHaveLength(1);
    expect(objects[0]).not.toBe(first);
    expect((await content(id)).body).toBe("Second market report");
  });

  test("concurrent replacements leave only the stored content's bytes", async () => {
    const id = randomUUID();
    const put = (text: string) =>
      app.inject({
        method: "PUT",
        url: `/api/knowledge-files/${id}/content`,
        payload: {
          filename: "market.md",
          mimeType: "text/markdown",
          content: Buffer.from(text).toString("base64"),
          knowledgeBaseId,
        },
      });

    const responses = await Promise.all(
      ["One", "Two", "Three"].map((text) => put(`${text} market report`)),
    );

    expect(responses.map((response) => response.statusCode)).toEqual([
      200, 200, 200,
    ]);
    expect(await storedObjects(id)).toHaveLength(1);
  });

  test("the blob provider can't be deleted while it holds a knowledge file", async () => {
    await upload("kept");

    await expect(
      blobProviderService.delete({ id: blobProviderId, organizationId }),
    ).rejects.toThrow("holds 1 stored file");
  });
});
