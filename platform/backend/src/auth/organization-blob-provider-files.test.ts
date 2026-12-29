import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { makeSignature } from "better-auth/crypto";
import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import OrganizationModel from "@/models/organization";
import { createKnowledgeFile } from "@/services/knowledge-file-bytes";
import { fileStore } from "@/skills-sandbox/file-store";
import { afterEach, beforeEach, expect, test } from "@/test";
import {
  storeFilesOnFilesystem,
  useFilesystemVolume,
} from "@/test/file-storage";
import { auth } from "./better-auth";

let volume: string;
let restoreVolume: () => void;

beforeEach(async () => {
  volume = await fs.mkdtemp(path.join(os.tmpdir(), "organization-files-"));
  restoreVolume = useFilesystemVolume(volume);
});
afterEach(async () => {
  restoreVolume();
  await fs.rm(volume, { recursive: true, force: true });
});

test("deleting an organization deletes its files held in blob providers, and their bytes", async ({
  makeOrganization,
  makeUser,
  makeMember,
  makeSession,
}) => {
  const organization = await makeOrganization();
  const admin = await makeUser();
  await makeMember(admin.id, organization.id, { role: "admin" });
  await storeFilesOnFilesystem({ organizationId: organization.id });
  const data = Buffer.from("hello");
  await fileStore.put({
    organizationId: organization.id,
    userId: admin.id,
    projectId: null,
    conversationId: null,
    filename: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: data.byteLength,
    data,
  });
  const knowledgeFile = await createKnowledgeFile({
    organizationId: organization.id,
    uploadedBy: admin.id,
    directoryId: null,
    filename: "policy.txt",
    mimeType: "text/plain",
    sizeBytes: data.byteLength,
    contentHash: "policy",
    data,
  });
  const organizationFolder = path.join(volume, organization.id);
  expect(await fs.readdir(organizationFolder, { recursive: true })).not.toEqual(
    [],
  );

  const session = await makeSession(admin.id, {
    activeOrganizationId: organization.id,
  });
  const signature = await makeSignature(
    session.token,
    process.env.ARCHESTRA_AUTH_SECRET as string,
  );
  const response = await auth.handler(
    new Request("http://localhost:3000/api/auth/organization/delete", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
        cookie: `archestra.session_token=${encodeURIComponent(`${session.token}.${signature}`)}`,
      },
      body: JSON.stringify({ organizationId: organization.id }),
    }),
  );

  expect(response.status, await response.text()).toBe(200);
  expect(await OrganizationModel.getById(organization.id)).toBeNull();
  expect(
    await db
      .select({ id: schema.kbFilesTable.id })
      .from(schema.kbFilesTable)
      .where(eq(schema.kbFilesTable.id, knowledgeFile.id)),
  ).toEqual([]);
  expect(
    await db
      .select({ id: schema.filesTable.id })
      .from(schema.filesTable)
      .where(eq(schema.filesTable.organizationId, organization.id)),
  ).toEqual([]);
  const remaining = await fs.readdir(organizationFolder, { recursive: true });
  const objects = [];
  for (const entry of remaining) {
    const stat = await fs.stat(path.join(organizationFolder, entry));
    if (stat.isFile()) objects.push(entry);
  }
  expect(objects).toEqual([]);
});
