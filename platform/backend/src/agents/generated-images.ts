import crypto from "node:crypto";
import type { UIMessage, UIMessageChunk } from "ai";
import logger from "@/logging";
import A2ATaskFileModel from "@/models/a2a/task-file";
import { fileStore } from "@/skills-sandbox/file-store";
import type { GeneratedImage } from "@/types/generated-image";

export type { GeneratedImage };

/**
 * Collects what one run hands the person besides its text: the images drawn
 * anywhere in it and the files its tools saved, the root agent's and every
 * delegated subagent's, since one sink is shared down the delegation chain. A
 * ChatOps run reads it at the end to post both into the thread.
 */
export class GeneratedImageSink {
  private readonly images: GeneratedImage[] = [];
  private readonly savedFiles = new Map<string, SavedFileRef>();

  add(image: GeneratedImage): void {
    this.images.push(image);
  }

  list(): GeneratedImage[] {
    return [...this.images];
  }

  /** A file a tool saved for the person (`save_file`, `download_file`, …). */
  addSavedFile(file: SavedFileRef): void {
    if (!this.savedFiles.has(file.fileId)) {
      this.savedFiles.set(file.fileId, file);
    }
  }

  /** The saved files, each once, in the order they were first saved. */
  listSavedFiles(): SavedFileRef[] {
    return [...this.savedFiles.values()];
  }
}

/** A file a run's tool saved, and whose files it is. */
export type SavedFileRef = {
  fileId: string;
  organizationId: string;
  userId: string;
};

/**
 * Applies `keepGeneratedImages`' rules to a run's live stream, so a live view
 * (a scheduled run's replay) shows each image the model drew once: drafts drawn
 * while thinking are held back, and a repeated image is passed on only once.
 * If the run finishes with no answer image, its last draft is passed on, the
 * one `keepGeneratedImages` keeps. Use one filter per run.
 */
export class LiveImageFilter {
  private readonly seen = new Set<string>();
  private answered = false;
  private lastDraft: (UIMessageChunk & { type: "file" }) | undefined;

  /** The chunks to pass on in place of `chunk`. */
  filter(chunk: UIMessageChunk): UIMessageChunk[] {
    if (chunk.type === "file" && chunk.mediaType.startsWith("image/")) {
      if (isThoughtPart(chunk)) {
        if (decodeImageDataUrl(chunk)) this.lastDraft = chunk;
        return [];
      }
      this.answered = true;
      return this.pass(chunk);
    }
    // A run that ends without an answer, finished or stopped, still shows the
    // last draft.
    if (RUN_END_CHUNKS.has(chunk.type) && !this.answered && this.lastDraft) {
      const draft = this.lastDraft;
      this.lastDraft = undefined;
      return [...this.pass(draft), chunk];
    }
    return [chunk];
  }

  private pass(chunk: UIMessageChunk & { type: "file" }): UIMessageChunk[] {
    // The same picture again is the same image, passed on once.
    const decoded = decodeImageDataUrl(chunk);
    const key = decoded ? sha256(decoded.data) : chunk.url;
    if (this.seen.has(key)) return [];
    this.seen.add(key);
    return [chunk];
  }
}

/** The chunks a run's live stream ends with. */
const RUN_END_CHUNKS = new Set<UIMessageChunk["type"]>([
  "finish",
  "abort",
  "error",
]);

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
  const seen = new Set<string>();
  const unsaved = new Map<string, Set<UIMessage["parts"][number]>>();
  let dropped = false;
  // A draft the model drew while thinking (Gemini's image models) is not the
  // answer: its last draft is the final image itself, so keeping it would post
  // the one image twice. Only when the model stopped before the answer is the
  // last draft that can be kept all there is, and then it is kept.
  const lastDraft = message.parts.some(
    (part) => isImagePart(part) && !isThoughtPart(part),
  )
    ? undefined
    : message.parts.findLast(
        (part) => part.type === "file" && decodeImageDataUrl(part) !== null,
      );
  for (const part of message.parts) {
    if (isThoughtPart(part) && part !== lastDraft) {
      dropped = true;
      continue;
    }
    const decoded = part.type === "file" ? decodeImageDataUrl(part) : null;
    if (!decoded) {
      parts.push(part);
      continue;
    }
    // The same picture again is the same image, kept once.
    const digest = sha256(decoded.data);
    if (seen.has(digest)) {
      dropped = true;
      continue;
    }
    const image = await saveImage({
      ...params,
      ...decoded,
      index: kept.length,
    });
    if (image) {
      // Only a kept image makes a later copy redundant: if saving failed, the
      // copy gets its own try, and once it is kept the failed one goes.
      seen.add(digest);
      const failed = unsaved.get(digest);
      if (failed) {
        const rest = parts.filter((p) => !failed.has(p));
        parts.splice(0, parts.length, ...rest);
        unsaved.delete(digest);
      }
      kept.push(image);
      params.sink?.add(image);
      parts.push({
        type: "text",
        text: `[Image ${image.filename} was attached to the reply.]`,
      });
    } else {
      unsaved.set(digest, (unsaved.get(digest) ?? new Set()).add(part));
      parts.push(part);
    }
  }
  if (kept.length > 0 || dropped) message.parts = parts;
  return kept;
}

// =============================================================================
// Internal helpers
// =============================================================================

function isImagePart(part: UIMessage["parts"][number]): boolean {
  return part.type === "file" && part.mediaType.startsWith("image/");
}

function isThoughtPart(
  part: UIMessage["parts"][number] | UIMessageChunk,
): boolean {
  if (part.type !== "file" || !part.providerMetadata) return false;
  return Object.values(part.providerMetadata).some(
    (metadata) => metadata?.thought === true,
  );
}

function sha256(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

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
