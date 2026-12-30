import { createHash } from "node:crypto";
import { TOOL_RUN_COMMAND_SHORT_NAME } from "@archestra/shared";
import type { ContentBlock } from "@modelcontextprotocol/sdk/types.js";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import config from "@/config";
import logger from "@/logging";
import { executionSandboxRegistry } from "@/skills-sandbox/execution-sandbox-registry";
import {
  SKILL_SANDBOX_HOME,
  SKILL_SANDBOX_TOOL_RESULTS_DIR,
} from "@/skills-sandbox/runtime-image";
import { skillSandboxRuntimeService } from "@/skills-sandbox/skill-sandbox-runtime-service";
import { isSkillSandboxAvailableForAgent } from "@/skills/skill-sandbox-availability";
import { asSandboxId } from "@/types";
import {
  CAPPED_TOOL_RESULT_META_KEY,
  type CappedToolResult,
  capToolResultText,
  MAX_TOOL_RESULT_CONTEXT_BYTES,
  utf8Length,
} from "@/utils/tool-result-cap";
import { uuidv5 } from "@/utils/uuid";

/** The run whose sandbox a tool result is saved to. */
export interface SpillContext {
  organizationId: string;
  userId: string;
  agentId: string;
  conversationId?: string;
  /** Headless runs (A2A, ChatOps, schedules) scope their sandbox by this. */
  scopeKey?: string;
  /** Encrypted chat: the sandbox would hold the result in plaintext. */
  suppressContentLogging?: boolean;
}

type ToolResult = string | { content: string; [key: string]: unknown };

/**
 * Bounds a chat tool result to {@link MAX_TOOL_RESULT_CONTEXT_BYTES} of
 * model-facing text, appending PostToolUse `hookFeedback` when present. An
 * oversized result is saved in full to the run's default sandbox so
 * the model can grep it with `run_command`; when that is not possible the
 * result is just truncated. Rich fields other than `content` stay intact for
 * the UI and the result is marked so history replay sends the capped text only.
 */
export async function capChatToolResult(params: {
  result: ToolResult;
  hookFeedback: string | null;
  context: SpillContext;
  toolCallId: string | undefined;
}): Promise<ToolResult> {
  const { result, hookFeedback, context, toolCallId } = params;
  const text = typeof result === "string" ? result : result.content;
  const suffix = hookFeedback ? `\n\n[hook feedback] ${hookFeedback}` : "";
  const textBytes = utf8Length(text);
  if (textBytes + utf8Length(suffix) <= MAX_TOOL_RESULT_CONTEXT_BYTES) {
    return withContent(result, text + suffix);
  }

  const path = await saveToSandbox({
    context,
    key: toolCallId,
    fileName: (fileId) => `${fileId}.txt`,
    data: Buffer.from(text, "utf8"),
    mimeType: "text/plain",
  });
  const content = capToolResultText({
    text,
    path,
    suffix,
    inspectTool: archestraMcpBranding.getToolName(TOOL_RUN_COMMAND_SHORT_NAME),
  });
  if (typeof result === "string") return content;
  const marker: CappedToolResult = {
    totalChars: text.length,
    ...(path ? { path } : {}),
  };
  const meta = isRecord(result._meta) ? result._meta : {};
  return {
    ...result,
    content,
    _meta: { ...meta, [CAPPED_TOOL_RESULT_META_KEY]: marker },
  };
}

/**
 * Saves text a tool leaves out of its own result, such as the lower-ranked
 * hits of a search, to the run's default sandbox. Returns the file's path, or
 * null when there is no sandbox to save to.
 */
export async function saveLeftOutToolResult(params: {
  text: string;
  context: SpillContext;
  toolCallId: string | undefined;
}): Promise<string | null> {
  const { text, context, toolCallId } = params;
  return saveToSandbox({
    context,
    // Apart from the file an oversized result of the same call is saved to.
    key: toolCallId && `${toolCallId}:left-out`,
    fileName: (fileId) => `${fileId}.json`,
    data: Buffer.from(text, "utf8"),
    mimeType: "application/json",
  });
}

/**
 * Replaces each file a tool returned as an embedded resource (base64 `blob`)
 * with a line of text naming it. The bytes are saved to the run's default
 * sandbox, whatever their size, so the model opens the file by path instead of
 * reading base64. The folder is the one oversized results go to, which the
 * default guardrails policy already treats as earlier tool results. When the
 * file cannot be saved, the text says that it cannot be opened.
 */
export async function saveEmbeddedFiles(params: {
  content: ContentBlock[];
  /** Absent when the caller has no sandbox to save to. */
  context: SpillContext | undefined;
  toolCallId: string | undefined;
}): Promise<ContentBlock[]> {
  const { content, context, toolCallId } = params;
  const saved: ContentBlock[] = [];
  for (const [index, item] of content.entries()) {
    if (item.type !== "resource" || !("blob" in item.resource)) {
      saved.push(item);
      continue;
    }
    const { uri, blob } = item.resource;
    const mimeType = item.resource.mimeType ?? "application/octet-stream";
    const data = Buffer.from(blob, "base64");
    const path = context
      ? await saveToSandbox({
          context,
          key: toolCallId && `${toolCallId}:${index}`,
          fileName: (fileId) => `${fileId}-${fileNameFromUri(uri)}`,
          data,
          mimeType,
        })
      : null;
    const sha256 = createHash("sha256").update(data).digest("hex");
    const facts = `${uri} (${mimeType}, ${data.length} bytes, sha256 ${sha256})`;
    saved.push({
      type: "text",
      text: path
        ? `[File ${facts} is saved in the sandbox at ${path} — open it with ${archestraMcpBranding.getToolName(TOOL_RUN_COMMAND_SHORT_NAME)}.]`
        : `[File ${facts} could not be saved to a sandbox, so it cannot be opened.]`,
    });
  }
  return saved;
}

// === Internal helpers ===

async function saveToSandbox(params: {
  context: SpillContext;
  /** Identifies the file within the sandbox, so a replayed call reuses it. */
  key: string | undefined;
  fileName: (fileId: string) => string;
  data: Buffer;
  mimeType: string;
}): Promise<string | null> {
  const { context, key, fileName, data, mimeType } = params;
  const { conversationId, scopeKey } = context;
  if (!key || context.suppressContentLogging) return null;
  if (data.length === 0) return null;
  if (data.length > config.skillsSandbox.artifactBytesLimit) return null;
  try {
    const available = await isSkillSandboxAvailableForAgent({
      userId: context.userId,
      organizationId: context.organizationId,
      agentId: context.agentId,
    });
    if (!available) return null;

    // run_command's default target, so the file lands where the model's next
    // command runs.
    const sandbox = await executionSandboxRegistry.getOrCreateRunDefault({
      organizationId: context.organizationId,
      userId: context.userId,
      conversationId: conversationId ?? null,
      isolationKey: scopeKey ?? null,
      defaultCwd: SKILL_SANDBOX_HOME,
    });
    if (!sandbox) return null;
    const fileId = uuidv5(key, sandbox.id);
    const name = fileName(fileId);
    const path = `${SKILL_SANDBOX_TOOL_RESULTS_DIR}/${name}`;
    await skillSandboxRuntimeService.uploadFile({
      sandboxId: asSandboxId(sandbox.id),
      path,
      data,
      mimeType,
      originalName: name,
      dedupeId: fileId,
    });
    return path;
  } catch (error) {
    logger.warn(
      { err: error, conversationId, scopeKey, key },
      "Could not save a tool result to the sandbox",
    );
    return null;
  }
}

/** The last path segment of a resource URI, reduced to safe filename characters. */
function fileNameFromUri(uri: string): string {
  const segment = uri.split(/[?#]/)[0].split("/").pop() ?? "";
  let name = segment;
  try {
    name = decodeURIComponent(segment);
  } catch {
    // not percent-encoded; use it as written
  }
  return name.replace(/[^\w.-]+/g, "_").slice(-MAX_FILE_NAME_LENGTH) || "file";
}

const MAX_FILE_NAME_LENGTH = 80;

function withContent(result: ToolResult, content: string): ToolResult {
  if (typeof result === "string") return content;
  return result.content === content ? result : { ...result, content };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
