/**
 * The wire contract with the `dreamer-curator-agent` binary, mirrored from
 * `archestra-rs/dreamer-curator-agent/src/ipc.rs`. Everything the binary sends
 * is parsed strictly: it reads repo content chosen by a model.
 */
import { z } from "zod";
import {
  type DreamerCuratorCompactionFailure,
  type DreamerCuratorTurnInput,
  type DreamerCuratorTurnPurpose,
  DreamerSkipReasonSchema,
} from "@/types/dreamer";

// ===== stdin / stdout =====

/** What the host decides per scope; the relay adds the socket and the token. */
export interface CuratorScopeInput {
  /** `null` for a personal scope that spans no single repo. */
  canonical_repo: string | null;
  commit_sha: string | null;
  /** The read-only checkout at `commit_sha`; `null` runs without repo tools. */
  repo_root: string | null;
  /**
   * An existing dir of the scope's evidence files, read-only, which the
   * agent's file tools read as `/evidence`; `null` for none.
   */
  evidence_dir: string | null;
  corpus_stats: Record<string, unknown>;
  insights: Array<{ insight_id: string } & Record<string, unknown>>;
  budgets: Record<string, unknown>;
  rejected_feedback: unknown[];
  dismissed_insight_keys: string[];
  system_prompt: string;
  model: string;
  max_turns: number;
  timeout_secs: number;
  /** The model's context window; the agent compacts its history below it. */
  context_window_tokens: number | null;
}

export const CuratorOutputSchema = z.strictObject({
  skipped: z.array(
    z.strictObject({
      insight_id: z.string(),
      category: DreamerSkipReasonSchema,
      detail: z.string(),
    }),
  ),
});
export type CuratorOutput = z.infer<typeof CuratorOutputSchema>;

// ===== Socket: model turns =====

const JsonObjectSchema = z.record(z.string(), z.unknown());

const WireToolCallSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  arguments: JsonObjectSchema,
});

export const WireMessageSchema = z.discriminatedUnion("role", [
  z.strictObject({ role: z.literal("system"), content: z.string() }),
  z.strictObject({ role: z.literal("user"), content: z.string() }),
  z.strictObject({
    role: z.literal("assistant"),
    content: z.string(),
    toolCalls: z.array(WireToolCallSchema),
  }),
  z.strictObject({
    role: z.literal("tool"),
    toolCallId: z.string(),
    name: z.string(),
    content: z.string(),
    isError: z.boolean(),
  }),
]);
export type WireMessage = z.infer<typeof WireMessageSchema>;

const WireToolSchema = z.strictObject({
  name: z.string().min(1),
  description: z.string(),
  parameters: JsonObjectSchema,
});
export type WireTool = z.infer<typeof WireToolSchema>;

const WireToolChoiceSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("auto") }),
  z.strictObject({ type: z.literal("none") }),
  z.strictObject({ type: z.literal("required") }),
  z.strictObject({
    type: z.literal("tools"),
    names: z.array(z.string()).min(1),
  }),
]);
export type WireToolChoice = z.infer<typeof WireToolChoiceSchema>;

/**
 * The provider SDK's assistant messages of every earlier turn, in order, so
 * reasoning signatures survive across turns. The relay keeps them; the agent
 * never sees them.
 */
const ProviderMetaSchema = z.strictObject({
  turns: z.array(
    // Empty for a turn whose answer was empty.
    z.array(z.looseObject({ role: z.literal("assistant") })),
  ),
});
export type ProviderMeta = z.infer<typeof ProviderMetaSchema>;

/**
 * Which messages carry a prompt-cache breakpoint, at the 5-minute TTL: calls
 * follow one another within seconds to minutes and each read refreshes the
 * entry for free, so a 1-hour write (2x input, not 1.25x) would buy nothing.
 * nitpicker's `CacheBreakpoints`, which the Curator agent sends per turn:
 * - `system_and_last`: the system prompt and the last message, for an agent
 *   loop whose next turn extends this one's prefix;
 * - `system`: the system prompt alone, for a one-shot stage (Miner, Grouper)
 *   whose instructions repeat while its data is new each call;
 * - `none`: nothing, for a summary that is never read back.
 */
const DreamerCacheBreakpointsSchema = z.enum([
  "none",
  "system",
  "system_and_last",
]);
export type DreamerCacheBreakpoints = z.infer<
  typeof DreamerCacheBreakpointsSchema
>;

/**
 * What a model turn is for. A compaction turn that fails does not end the
 * scope: the agent goes on with its history uncompacted.
 */
const TurnPurposeSchema = z.enum(["agent", "compaction"]);

export const ChatTurnRequestSchema = z.strictObject({
  token: z.string(),
  purpose: TurnPurposeSchema,
  /** Where the agent's nitpicker put the turn's cache breakpoints. */
  cache: DreamerCacheBreakpointsSchema,
  messages: z.array(WireMessageSchema),
  tools: z.array(WireToolSchema),
  toolChoice: WireToolChoiceSchema.optional(),
});
export type ChatTurnRequest = z.infer<typeof ChatTurnRequestSchema>;

export interface ChatTurnReply {
  content: string;
  toolCalls: Array<z.infer<typeof WireToolCallSchema>>;
  usage: { inputTokens: number; outputTokens: number };
}

// ===== Socket: host tools =====

const TargetRefSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("repo_file"), rel_path: z.string() }),
  z.strictObject({ kind: z.literal("repo_skill"), skill_path: z.string() }),
  z.strictObject({ kind: z.literal("personal_settings"), path: z.string() }),
  z.strictObject({ kind: z.literal("personal_skill"), name: z.string() }),
  z.strictObject({ kind: z.literal("personal_rule") }),
]);
export const ResolveTargetArgsSchema = z.strictObject({
  target: TargetRefSchema,
  citations: z.array(z.string()),
});
export type ResolveTargetArgs = z.infer<typeof ResolveTargetArgsSchema>;

export type ResolveTargetResult =
  | {
      status: "resolved";
      destination: string;
      base_text: string;
      base_hash: string;
      remaining_budget_lines: number;
    }
  | { status: "abstain"; reason: string };

export const SubmitProposalArgsSchema = z.strictObject({
  insight_ids: z.array(z.string()),
  change: z.enum(["rule", "skill_edit", "new_skill", "setup"]),
  target: TargetRefSchema,
  edits: z.array(z.strictObject({ old: z.string(), new: z.string() })),
  /** Only for a new skill: its `references/<file>`; absent when it has none. */
  references: z
    .array(z.strictObject({ file: z.string(), text: z.string() }))
    .optional(),
  citations: z.array(z.string()),
  grounding: z.array(
    z.strictObject({
      kind: z.enum([
        "path",
        "command",
        "script",
        "env",
        "flag",
        "skill",
        "table",
        "route",
      ]),
      value: z.string(),
    }),
  ),
  rationale: z.string(),
});
export type SubmitProposalArgs = z.infer<typeof SubmitProposalArgsSchema>;

export type SubmitProposalResult =
  | { status: "accepted"; proposal_ref: string }
  | { status: "rejected"; reason: string };

export const HostToolRequestSchema = z.strictObject({
  token: z.string(),
  hostTool: z.enum(["resolve_target", "submit_proposal"]),
  args: z.unknown(),
  toolCallId: z.string().min(1),
});

/**
 * The model's call a host tool answers; receipts are keyed on the turn that
 * made it and its id, since a provider may reuse ids across turns.
 */
export interface HostToolCall {
  toolCallId: string;
  /** The ordinal of the model turn whose answer made the call. */
  turn: number;
}

/** One model turn as the relay answered it, without the earlier turns. */
export interface CuratorTurnRecord {
  content: string;
  toolCalls: ChatTurnReply["toolCalls"];
  usage: ChatTurnReply["usage"];
  /** The provider's own messages of this turn. */
  providerTurn: ProviderMeta["turns"][number];
}

/**
 * A turn as the store keeps it. A compaction turn that failed is kept too: an
 * agent started again fails it the same way, so its conversation does not
 * take another path from there.
 */
export type StoredTurn =
  | { kind: "answered"; turn: CuratorTurnRecord }
  | {
      kind: "failed";
      reason: CompactionFailure;
      /** What the provider billed for an answer that was not taken; null when none came. */
      usage: ChatTurnReply["usage"] | null;
    };

export type CompactionFailure = DreamerCuratorCompactionFailure;

/**
 * Where the relay keeps the scope's model turns, so an agent started again
 * after a crash gets each answered turn back instead of a new provider call.
 * A turn is keyed by its ordinal, the count of model turns the agent asked
 * for before it: compaction empties the conversation, so the conversation
 * cannot number its turns. `request` hashes the turn's whole conversation: a
 * different conversation at an ordinal is not answered from the store.
 */
export interface CuratorTurnStore {
  replay(ordinal: number, request: string): StoredTurn | undefined;
  /**
   * Resolves while a turn the store does not have may be paid for; throws
   * (the run is no longer the worker's) before the provider is asked.
   */
  admit(): Promise<void>;
  /** Resolves once the turn is kept; the agent gets it only then. */
  record(
    ordinal: number,
    request: string,
    turn: StoredTurn,
    asked: AskedTurn,
  ): Promise<void>;
}

/** What a turn the store keeps was asked with, for its trajectory. */
export type AskedTurn = {
  purpose: DreamerCuratorTurnPurpose;
  /** Null for input no store takes. */
  input: DreamerCuratorTurnInput | null;
};

/** The host side of `resolve_target` and `submit_proposal` for one scope. */
export interface CuratorHostTools {
  resolveTarget(
    args: ResolveTargetArgs,
    call: HostToolCall,
  ): Promise<ResolveTargetResult>;
  submitProposal(
    args: SubmitProposalArgs,
    call: HostToolCall,
  ): Promise<SubmitProposalResult>;
}
