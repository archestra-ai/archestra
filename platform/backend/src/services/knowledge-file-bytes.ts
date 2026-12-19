import { randomUUID } from "node:crypto";
import { KbFileModel } from "@/models";
import {
  insertWithBytes,
  removeStoredBytes,
} from "@/skills-sandbox/file-storage";

/**
 * Knowledge files with their bytes: stored where the organization's file
 * storage setting says (in Postgres, or in its blob provider under
 * `.knowledge-files/<file id>/`), and removed with the row.
 */

type CreateParams = Omit<
  Parameters<typeof KbFileModel.create>[0],
  "id" | "bytes"
> & { data: Buffer };

/** Store a new knowledge file's bytes, then its row. */
export async function createKnowledgeFile(params: CreateParams) {
  const { data, ...row } = params;
  const id = randomUUID();
  const file = await insertWithBytes(
    {
      organizationId: params.organizationId,
      folder: "knowledgeFiles",
      path: [id, randomUUID()],
      data,
    },
    (bytes) => KbFileModel.create({ ...row, id, bytes }),
  );
  if (!file) throw new Error("A knowledge file insert returned no row");
  return file;
}

/**
 * Create the file with the client-chosen id, or replace its content. Null when
 * a file with this id exists and the uploader may not replace it; then nothing
 * changed. A replaced file's previous bytes are removed.
 */
export async function upsertKnowledgeFileContent(
  params: Omit<
    Parameters<typeof KbFileModel.upsertContent>[0],
    "bytes" | "sizeBytes"
  > & { data: Buffer },
) {
  const { data, ...row } = params;
  const upserted = await insertWithBytes(
    {
      organizationId: params.organizationId,
      folder: "knowledgeFiles",
      // A new object per content: the previous one stays readable until the
      // replacement is committed, and stays put when it is refused.
      path: [params.id, randomUUID()],
      data,
    },
    (bytes) =>
      KbFileModel.upsertContent({
        ...row,
        sizeBytes: data.byteLength,
        bytes,
      }),
  );
  if (!upserted) return null;
  if (upserted.previous) await removeStoredBytes([upserted.previous]);
  return upserted.file;
}

/** Delete a knowledge file and its bytes. False when there was no file. */
export async function deleteKnowledgeFile(params: {
  id: string;
  organizationId: string;
}): Promise<boolean> {
  const deleted = await KbFileModel.delete(params);
  if (!deleted) return false;
  await removeStoredBytes([deleted]);
  return true;
}
