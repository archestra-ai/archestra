import crypto from "node:crypto";
import type { UIMessage } from "ai";
import logger from "@/logging";
import A2ATaskFileModel from "@/models/a2a/task-file";
import { fileStore } from "@/skills-sandbox/file-store";
import type { GeneratedImage } from "@/types/generated-image";

export type { GeneratedImage };

/**
 * Collects the images drawn anywhere in one run: the root agent's and every
 * delegated subagent's, since one sink is shared down the delegation chain. A
 * ChatOps run reads it at the end to post the images into the thread.
 */
export class GeneratedImageSink {
  private readonly images: GeneratedImage[] = [];

  add(image: GeneratedImage): void {
    this.images.push(image);
  }

  list(): GeneratedImage[] {
    return [...this.images];
  }
}

/** Images larger than this are not kept: no chat platform shows them. */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/**
 * Save the images a model returned in `message` as the user's files, link them
 * to the run's A2A task (so A2A callers get them as file parts), hand them to
 * the sink, and take their inline bytes out of the message. Left in, the bytes
 * would be stored with the conversation and sent back to the model every turn.
 */
export async function keepGeneratedImages(params: {
  message: UIMessage;
  organizationId: string;
  userId: string;
  agentName: string;
  runId?: string;
  sink?: GeneratedImageSink;
}): Promise<GeneratedImage[]> {
  const { message } = params;
  const kept: GeneratedImage[] = [];
  const parts: UIMessage["parts"] = [];
  for (const part of message.parts) {
    const decoded = part.type === "file" ? decodeImageDataUrl(part) : null;
    if (!decoded) {
      parts.push(part);
      continue;
    }
    const image = await saveImage({
      ...params,
      ...decoded,
      index: kept.length,
    });
    if (image) {
      kept.push(image);
      params.sink?.add(image);
      parts.push({
        type: "text",
        text: `[Image ${image.filename} was attached to the reply.]`,
      });
    } else {
      parts.push(part);
    }
  }
  if (kept.length > 0) message.parts = parts;
  return kept;
}

// =============================================================================
// Internal helpers
// =============================================================================

function decodeImageDataUrl(part: {
  mediaType: string;
  url: string;
}): { mimeType: string; data: Buffer } | null {
  if (!part.mediaType.startsWith("image/")) return null;
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(part.url);
  if (!match || !match[2]) return null;
  const data = Buffer.from(match[3], "base64");
  if (data.byteLength === 0 || data.byteLength > MAX_IMAGE_BYTES) return null;
  return { mimeType: part.mediaType, data };
}

async function saveImage(params: {
  organizationId: string;
  userId: string;
  agentName: string;
  runId?: string;
  mimeType: string;
  data: Buffer;
  index: number;
}): Promise<GeneratedImage | null> {
  // A run with no user behind it (team and organization tokens run as
  // "system") has nowhere to keep it. User ids are not UUIDs: better-auth
  // makes random strings.
  if (!params.userId || params.userId === "system") return null;
  const filename = `${slug(params.agentName)}-${crypto.randomUUID().slice(0, 8)}.${extension(params.mimeType)}`;
  try {
    const row = await fileStore.put({
      organizationId: params.organizationId,
      userId: params.userId,
      projectId: null,
      conversationId: null,
      filename,
      mimeType: params.mimeType,
      sizeBytes: params.data.byteLength,
      data: params.data,
    });
    if (params.runId) {
      await A2ATaskFileModel.recordForTask({
        taskId: params.runId,
        fileId: row.id,
      });
    }
    return {
      fileId: row.id,
      organizationId: params.organizationId,
      userId: params.userId,
      filename,
      mimeType: params.mimeType,
      data: params.data,
    };
  } catch (error) {
    logger.warn(
      { error, organizationId: params.organizationId },
      "[GeneratedImages] Failed to save an image the model drew",
    );
    return null;
  }
}

function slug(name: string): string {
  const value = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return value.slice(0, 40) || "image";
}

function extension(mimeType: string): string {
  const subtype = mimeType.split("/")[1]?.split("+")[0] ?? "";
  if (subtype === "jpeg") return "jpg";
  return /^[a-z0-9]{1,8}$/.test(subtype) ? subtype : "img";
}
