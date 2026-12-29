import type * as Wire from "@archestra/nocturne-rs/wire";
import {
  NocturneChangeKindSchema,
  type NocturneCuratorCompactionFailure,
  type NocturneCuratorFailedTurn,
  NocturneCuratorSkippedSchema,
  type NocturneCuratorTurnInput,
  type NocturneCuratorTurnPurpose,
  NocturneGroundingSchema,
  NocturneHandoffSchema,
  NocturnePolicyDraftSchema,
  NocturneProposalEditSchema,
  NocturneSkillReferenceSchema,
} from "@archestra/shared/nocturne";
import { z } from "zod";

// The frames the `nocturne-curator-agent` binary sends, parsed strictly: it
// reads repo content chosen by a model. Each schema is pinned to its
// generated wire type; what the host sends is typed by `wire.d.ts` alone.

export const CuratorOutputSchema: z.ZodType<Wire.CuratorOutput> =
  z.strictObject({ skipped: z.array(NocturneCuratorSkippedSchema) });

// ===== Socket: model turns =====

const JsonObjectSchema = z.record(z.string(), z.json());

const WireToolCallSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  arguments: JsonObjectSchema,
});

const WireMessageSchema = z.discriminatedUnion("role", [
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

const WireToolSchema = z.strictObject({
  name: z.string().min(1),
  description: z.string(),
  parameters: JsonObjectSchema,
});

const WireToolChoiceSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("auto") }),
  z.strictObject({ type: z.literal("none") }),
  z.strictObject({ type: z.literal("required") }),
  z.strictObject({
    type: z.literal("tools"),
    names: z.array(z.string()).min(1),
  }),
]);

/**
 * The provider SDK's assistant messages of one turn, kept by the relay so
 * reasoning signatures survive across turns; empty for an empty answer.
 */
export type ProviderTurn = Array<
  { role: "assistant" } & Record<string, unknown>
>;

/** `main`, or a subagent's: `main.2` is the second `main` spawned. */
const AgentLaneSchema = z.string().regex(/^main(\.\d+)*$/);

export const ChatTurnRequestSchema: z.ZodType<Wire.ChatTurnRequest> =
  z.strictObject({
    token: z.string(),
    lane: AgentLaneSchema,
    purpose: z.enum(["agent", "compaction"]),
    /** Where the agent's nitpicker put the turn's cache breakpoints. */
    cache: z.enum(["none", "system", "system_and_last"]),
    messages: z.array(WireMessageSchema),
    tools: z.array(WireToolSchema),
    toolChoice: WireToolChoiceSchema.optional(),
  });

// ===== Socket: host tools =====

// The binary drops blank padding; a blank required selector never names a target.
const SelectorSchema = z
  .string()
  .refine((value) => value.trim().length > 0, "must not be blank");

const TargetRefSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("repo_file"), rel_path: SelectorSchema }),
  z.strictObject({ kind: z.literal("repo_skill"), skill_path: SelectorSchema }),
  z.strictObject({
    kind: z.literal("personal_settings"),
    path: SelectorSchema,
  }),
  z.strictObject({ kind: z.literal("personal_skill"), name: SelectorSchema }),
  z.strictObject({ kind: z.literal("personal_rule") }),
  z.strictObject({ kind: z.literal("repo_handoff") }),
  z.strictObject({ kind: z.literal("personal_handoff") }),
]);
export const ResolveTargetArgsSchema: z.ZodType<Wire.ResolveTargetArgs> =
  z.strictObject({
    target: TargetRefSchema,
    citations: z.array(z.string()),
  });

export const SubmitProposalArgsSchema: z.ZodType<Wire.SubmitProposalArgs> =
  z.strictObject({
    insight_ids: z.array(z.string()),
    change: NocturneChangeKindSchema,
    target: TargetRefSchema,
    edits: z.array(z.strictObject(NocturneProposalEditSchema.shape)),
    /** Only for a new skill: its `references/<file>`; absent when it has none. */
    references: z
      .array(z.strictObject(NocturneSkillReferenceSchema.shape))
      .optional(),
    /** The other files of the same repo it edits at once. */
    additional_files: z
      .array(
        z.strictObject({
          target: TargetRefSchema,
          edits: z.array(z.strictObject(NocturneProposalEditSchema.shape)),
        }),
      )
      .optional(),
    /** Why each passage the edits take out may go. */
    removals: z
      .array(
        z.strictObject({
          text: z.string(),
          because: z.discriminatedUnion("kind", [
            z.strictObject({ kind: z.literal("dead"), names: z.string() }),
            z.strictObject({
              kind: z.literal("stated"),
              file: z.string(),
              quote: z.string(),
            }),
          ]),
        }),
      )
      .optional(),
    /** Only for a handoff: its brief. */
    handoff: z
      .strictObject({
        ...NocturneHandoffSchema.shape,
        done_condition: z.string(),
        // Where the policy is kept is the host's to say.
        policy: z
          .strictObject(
            NocturnePolicyDraftSchema.omit({ repository: true }).shape,
          )
          .optional(),
      })
      .nullable()
      .optional(),
    citations: z.array(z.string()),
    grounding: z.array(z.strictObject(NocturneGroundingSchema.shape)),
    rationale: z.string(),
  });

export const HostToolRequestSchema: z.ZodType<Wire.HostToolRequest<unknown>> =
  z.strictObject({
    token: z.string(),
    hostTool: z.enum(["resolve_target", "submit_proposal"]),
    args: z.unknown(),
    lane: AgentLaneSchema,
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

/** One model turn as the relay answered it, with the provider's own messages of it. */
export type CuratorTurnRecord = Wire.ChatTurnReply & {
  providerTurn: ProviderTurn;
};

/**
 * A turn as the store keeps it. A failed turn the scope went on after (a
 * summary, a subagent's) is kept too: an
 * agent started again fails it the same way, so its conversation does not
 * take another path from there.
 */
export type StoredTurn =
  | { kind: "answered"; turn: CuratorTurnRecord }
  | NocturneCuratorFailedTurn;

/** A kept turn as an agent started again gets it: a failed summary fails again. */
export type ReplayedTurn =
  | { kind: "answered"; turn: CuratorTurnRecord }
  | { kind: "failed" };

/** Where a turn stands: the `nth` (from 0) its lane asked for. */
export type TurnPlace = { lane: Wire.AgentLane; nth: number };

/**
 * A turn's number in the scope, and its answer when it is kept; `diverged`
 * when the lane now asks something else than it did and the scope's other
 * lanes may rest on what it did: the scope starts over.
 */
export type PlacedTurn =
  | { kind: "placed"; ordinal: number; kept?: ReplayedTurn }
  | { kind: "diverged" };

/** Why a kept turn has no answer though the scope went on. */
export type SurvivedFailure = NocturneCuratorCompactionFailure;

/**
 * Where the relay keeps the scope's model turns, so an agent started again
 * after a crash gets each answered turn back instead of a new provider call.
 * A turn is keyed by its lane and its place in it, the count of model turns
 * the lane asked for before it: compaction empties the conversation, so the
 * conversation cannot number its turns, and lanes run at once, so the scope
 * cannot either. `request` hashes the turn's whole conversation: a different
 * conversation at a place is not answered from the store.
 */
export interface CuratorTurnStore {
  place(at: TurnPlace, request: string): Promise<PlacedTurn>;
  /**
   * Whether a turn the store does not hold may go to the model: false when
   * what the brief quotes no longer stands. Then nothing is sent or kept,
   * and the scope starts over without it.
   */
  admit(): Promise<boolean>;
  /** Resolves once the turn is kept; the agent gets it only then. */
  record(
    ordinal: number,
    request: string,
    turn: StoredTurn,
    asked: AskedTurn,
  ): Promise<void>;
  /**
   * An agent turn the provider billed that ends the scope (cut short, or
   * unstorable): into the trajectory alone, so its tokens add up to the
   * run's. Nothing replays it.
   */
  logFailed(
    ordinal: number,
    failed: NocturneCuratorFailedTurn,
    asked: AskedTurn,
  ): Promise<void>;
}

/** What a turn the store keeps was asked with, for its trajectory. */
export type AskedTurn = {
  lane: Wire.AgentLane;
  purpose: NocturneCuratorTurnPurpose;
  /** Null for input no store takes. */
  input: NocturneCuratorTurnInput | null;
};

/** The host side of `resolve_target` and `submit_proposal` for one scope. */
export interface CuratorHostTools {
  resolveTarget(
    args: Wire.ResolveTargetArgs,
    call: HostToolCall,
  ): Promise<Wire.ResolveTargetResult>;
  submitProposal(
    args: Wire.SubmitProposalArgs,
    call: HostToolCall,
  ): Promise<Wire.SubmitProposalResult>;
}
