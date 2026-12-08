/**
 * OpenAPPA denial notices.
 *
 * When OpenAPPA blocks a tool call, the proxy replaces it with a notice tool call.
 * The notice keeps the original call ID and position, and carries the ruling
 * in plain text so client safety classifiers inspect clear text.
 *
 * On later requests, the proxy restores notice calls back to original tool calls
 * and injects the ruling as their result.
 */
import { isDeepStrictEqual } from "node:util";
import {
  PROXY_STAMPED_TOOL_ARGUMENTS,
  TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import { policyCallId } from "./call-id";

/** Incremented when the notice payload structure changes. */
const NOTICE_VERSION = 1;

/**
 * How a sealed ruling answers its call's result. `unrecorded`: the runtime
 * holds no record of the call, so the result never reaches it. `carried`: the
 * runtime recorded the denial, and the ruling the client could act on
 * replaces the one the runtime answers with.
 */
const NoticeAnswer = z.enum(["unrecorded", "carried"]);
export type NoticeAnswer = z.infer<typeof NoticeAnswer>;

/** The proxy's seal on a ruling it answers itself (`notice-seal.ts`), unverified. */
const NoticeSeal = z.object({
  answers: NoticeAnswer,
  mac: z.string().regex(/^[0-9a-f]{64}$/),
});
export type NoticeSeal = z.infer<typeof NoticeSeal>;

/** Notice call metadata used to restore the original call on subsequent turns. */
const NoticeMetadata = z.object({
  v: z.literal(NOTICE_VERSION),
  call_id: z.string().min(1),
  namespace: z.string().min(1).optional(),
  /** The proxy's seal on a ruling it answers itself (`notice-seal.ts`). */
  seal: NoticeSeal.optional(),
});

const FunctionArguments = z.union([
  z.string().refine((value) => isRecord(parseJson(value)), "a JSON object"),
  z.record(z.string(), z.unknown()),
]);

/**
 * Receipt metadata attached to a direct execute_remedy_plan call.
 * Consumed by the gateway and stripped before forwarding to the model provider.
 */
export const RemedyExecutionSchema = z.object({
  v: z.literal(1),
  kind: z.literal("appa_remedy"),
  call_id: z.string().min(1).max(512),
  // Display context only for client-decorated tool names.
  tool_name: z.string().min(1).max(512),
  /** Namespace the control was called in, when the wire has namespaces. */
  namespace: z
    .string()
    .min(1)
    .max(512)
    .optional()
    .describe("Optional MCP namespace of the remedy tool."),
  original_arguments: z
    .string()
    .refine((value) => isRecord(parseJson(value)), "a JSON object"),
});

/**
 * Schema for notice arguments. Standard function calls accept JSON objects;
 * custom tool calls accept an object with an input string. Historical `offers`
 * are not part of the schema and are ignored on read.
 */
export const NoticeArguments = z
  .object({
    tool: z.string().min(1),
    arguments: FunctionArguments,
    ruling: z.string().min(1),
    notice: NoticeMetadata.extend({ custom: z.literal(true).optional() }),
  })
  .superRefine((value, context) => {
    if (!value.notice.custom) return;
    const customArguments =
      typeof value.arguments === "string"
        ? parseJson(value.arguments)
        : value.arguments;
    if (
      !isRecord(customArguments) ||
      Object.keys(customArguments).length !== 1 ||
      typeof customArguments.input !== "string"
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["arguments"],
        message: "a custom call requires an input string",
      });
    }
  });

type NoticeFunctionCall = {
  kind: "function";
  arguments: Record<string, unknown>;
  /** Validated source text for wires that require byte-stable history. */
  rawArguments?: string;
};

type NoticeCustomCall = {
  kind: "custom";
  input: string;
};

export type NoticeOriginalCall = NoticeFunctionCall | NoticeCustomCall;

/** Shared plugin/MCP execution receipt contract. */
export type RemedyExecution = z.infer<typeof RemedyExecutionSchema>;

type ParsedRemedyExecution = RemedyExecution & {
  parsedOriginalArguments: Record<string, unknown>;
};

type AppaNotice = {
  /** The provider call id of the denied call, which the notice reuses. */
  id: string;
  /** The tool the model named, as it was spelled on the wire. */
  tool: string;
  /** The denied call, normalized once at the protocol boundary. */
  original: NoticeOriginalCall;
  /** The rendered ruling the client shows and the provider later receives. */
  result: string;
  /** True when the original call was a free-form custom tool. */
  custom?: boolean;
  /** The namespace of the original tool declaration (e.g. in Codex). */
  namespace?: string;
  /** The proxy's seal on `result`, unverified until checked against a session. */
  seal?: NoticeSeal;
};

/** A notice read back from history, as its seal is checked against. */
type ReadNotice = AppaNotice & {
  /** The call id the notice records, as written in it. */
  recordedCallId: string;
};

export function buildNoticeArguments(
  notice: Omit<AppaNotice, "original"> & {
    /** Original call arguments as an object or JSON string. */
    arguments: Record<string, unknown> | string;
  },
): z.infer<typeof NoticeArguments> {
  const original =
    normalizeOriginalCall({
      custom: notice.custom,
      arguments: notice.arguments,
    }) ??
    // Arguments that are not a JSON object (often a truncated stream) are
    // denied before evaluation and never run. The notice records the call
    // with no arguments, as the Anthropic adapter does for such input, so the
    // ruling still reaches the client and restores on later turns.
    (notice.custom ? undefined : { kind: "function" as const, arguments: {} });
  if (!original) {
    throw new TypeError("OpenAPPA custom notice requires a string input");
  }
  return {
    tool: notice.tool,
    arguments:
      original.kind === "custom"
        ? { input: original.input }
        : (original.rawArguments ?? original.arguments),
    ruling: notice.result,
    notice: {
      v: NOTICE_VERSION,
      call_id: notice.id,
      ...(notice.custom ? { custom: true } : {}),
      ...(notice.namespace ? { namespace: notice.namespace } : {}),
      ...(notice.seal ? { seal: notice.seal } : {}),
    },
  };
}

/** Parses notice arguments and validates matching call ID. */
export function readNotice(params: {
  callId: string;
  arguments: unknown;
}): ReadNotice | null {
  const parsed = NoticeArguments.safeParse(
    typeof params.arguments === "string"
      ? parseJson(params.arguments)
      : params.arguments,
  );
  if (!parsed.success) return null;
  const { tool, arguments: args, ruling, notice } = parsed.data;
  if (!namesCall(notice.call_id, params.callId)) return null;
  const original = normalizeOriginalCall({
    custom: notice.custom,
    arguments: args,
  });
  if (!original) return null;
  return {
    id: params.callId,
    recordedCallId: notice.call_id,
    tool,
    original,
    result: ruling,
    ...(notice.custom ? { custom: true } : {}),
    ...(notice.namespace ? { namespace: notice.namespace } : {}),
    ...(notice.seal ? { seal: notice.seal } : {}),
  };
}

/**
 * Whether a notice or receipt was written for the call it rides on: under the
 * call's policy id, or under its wire id by a release that knew no other.
 */
function namesCall(recordedId: string, wireId: string): boolean {
  return recordedId === wireId || recordedId === policyCallId(wireId);
}

/** Reads an execution receipt attached to a direct remedy control call. */
export function readRemedyExecution(params: {
  callId: string;
  toolName: string;
  namespace?: string;
  arguments: unknown;
}): ParsedRemedyExecution | null {
  const argumentsValue =
    typeof params.arguments === "string"
      ? parseJson(params.arguments)
      : params.arguments;
  if (!isRecord(argumentsValue)) return null;
  const parsed = RemedyExecutionSchema.safeParse(argumentsValue.execution);
  if (
    !parsed.success ||
    !namesCall(parsed.data.call_id, params.callId) ||
    parsed.data.tool_name !== params.toolName ||
    parsed.data.namespace !== params.namespace
  )
    return null;
  const parsedOriginalArguments = parseJson(parsed.data.original_arguments);
  if (!isRecord(parsedOriginalArguments)) return null;
  const modelArguments = withoutProxyMembers(parsedOriginalArguments);
  // The stamp attaches the receipt and current trajectory
  // to the arguments, replacing any values echoed by the model.
  // The remaining arguments represent the model's original tool call.
  // Keep exact model bytes unless old history echoes private transport fields.
  if (!isDeepStrictEqual(withoutProxyMembers(argumentsValue), modelArguments))
    return null;
  return {
    ...parsed.data,
    original_arguments:
      Object.keys(modelArguments).length ===
      Object.keys(parsedOriginalArguments).length
        ? parsed.data.original_arguments
        : JSON.stringify(modelArguments),
    parsedOriginalArguments: modelArguments,
  };
}

// === Internal helpers ===

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Returns remedy arguments without current or legacy proxy-owned fields.
 */
function withoutProxyMembers(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const stamped: readonly string[] =
    PROXY_STAMPED_TOOL_ARGUMENTS[TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME];
  return Object.fromEntries(
    Object.entries(args).filter(([name]) => !stamped.includes(name)),
  );
}

/** Normalizes notice arguments into a typed function call or custom tool call. */
function normalizeOriginalCall(params: {
  custom: boolean | undefined;
  arguments: unknown;
}): NoticeOriginalCall | undefined {
  const rawArguments =
    typeof params.arguments === "string" ? params.arguments : undefined;
  const argumentsValue = rawArguments
    ? parseJson(rawArguments)
    : params.arguments;
  if (!isRecord(argumentsValue)) return undefined;
  if (!params.custom) {
    return {
      kind: "function",
      arguments: argumentsValue,
      ...(rawArguments ? { rawArguments } : {}),
    };
  }
  return typeof argumentsValue.input === "string"
    ? { kind: "custom", input: argumentsValue.input }
    : undefined;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}
