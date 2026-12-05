// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { gunzipSync, gzipSync } from "node:zlib";
import type { LogArchivePointer } from "@archestra/shared";
import { z } from "zod";
import {
  ArchivedInteractionMetadataSchema,
  ArchivedMcpToolCallMetadataSchema,
} from "@/types/log-archive.ee";

/**
 * The objects the log archive writes: one gzipped JSON document per log row,
 * keyed by the row's day so a bucket lifecycle rule can expire them by age.
 */

export type LogArchiveKind = "interaction" | "mcp_tool_call";

/** The relative key of a row's object; the provider adds its own prefix. */
export function logArchiveObjectKey(params: {
  kind: LogArchiveKind;
  id: string;
  /** The row's created_at as Postgres text, e.g. `2026-10-01 12:34:56.789`. */
  createdAt: string;
}): string {
  // Hive-style partition folder (`date=YYYY-MM-DD`), so query engines that
  // read the bucket as a table (BigQuery, Athena, Spark) skip the days a
  // query doesn't ask for.
  const date = params.createdAt.slice(0, 10);
  const folder = params.kind === "interaction" ? "llm" : "mcp";
  return `log-archive/${folder}/date=${date}/${params.id}.json.gz`;
}

const ArchivedInteractionSchema = z.object({
  v: z.literal(1),
  kind: z.literal("interaction"),
  id: z.string(),
  createdAt: z.string(),
  metadata: ArchivedInteractionMetadataSchema.optional(),
  request: z.unknown(),
  processedRequest: z.unknown(),
  response: z.unknown(),
});

const ArchivedMcpToolCallSchema = z.object({
  v: z.literal(1),
  kind: z.literal("mcp_tool_call"),
  id: z.string(),
  createdAt: z.string(),
  metadata: ArchivedMcpToolCallMetadataSchema.optional(),
  toolCall: z.unknown(),
  toolResult: z.unknown(),
});

const ArchivedObjectSchema = z.discriminatedUnion("kind", [
  ArchivedInteractionSchema,
  ArchivedMcpToolCallSchema,
]);

export type ArchivedInteraction = z.infer<typeof ArchivedInteractionSchema>;
export type ArchivedMcpToolCall = z.infer<typeof ArchivedMcpToolCallSchema>;
type ArchivedObject = z.infer<typeof ArchivedObjectSchema>;

export function encodeArchivedObject(object: ArchivedObject): Buffer {
  return gzipSync(JSON.stringify(object));
}

/**
 * Decode an archived object and check it is the row the pointer was read
 * from: a key reused for another row would otherwise show the wrong content.
 */
export function decodeArchivedObject<K extends LogArchiveKind>(params: {
  body: Buffer;
  kind: K;
  id: string;
  pointer: LogArchivePointer;
}): K extends "interaction" ? ArchivedInteraction : ArchivedMcpToolCall {
  const object = ArchivedObjectSchema.parse(
    JSON.parse(gunzipSync(params.body).toString("utf8")),
  );
  if (object.kind !== params.kind || object.id !== params.id) {
    throw new Error(
      `Archived object ${params.pointer.key} holds ${object.kind} ${object.id}, not ${params.kind} ${params.id}`,
    );
  }
  return object as K extends "interaction"
    ? ArchivedInteraction
    : ArchivedMcpToolCall;
}
