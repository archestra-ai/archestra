import * as napi from "@archestra/nocturne-rs";
import type * as Wire from "@archestra/nocturne-rs/wire";
import type { AnswersParse } from "@/decisions/transport";
import type { NocturnePromptHash } from "@/types/nocturne";

/**
 * A session piece as the core reads it, encoded once for every call about
 * the piece: its events may run to megabytes.
 */
export type EncodedPiece = string & { readonly __brand: "EncodedPiece" };

/** A piece of a session file with what the host keeps of it. */
export type SessionPiece = Wire.SessionPiece & {
  meta: { prompt_hashes: NocturnePromptHash[] };
};

/**
 * The nocturne core (`@archestra/nocturne-rs`) typed by its generated wire
 * types (`wire.d.ts`): each call stringifies its input and parses its output
 * here, once.
 */
export const nocturneCore = {
  encodePiece: (piece: Wire.Session) => JSON.stringify(piece) as EncodedPiece,
  readSessionGzip: (sessionId: string, gzip: Buffer) => {
    const json = napi.readClaudeCodeGzipPieces(sessionId, gzip);
    return {
      pieces: parsed<SessionPiece[]>(json),
      bytes: Buffer.byteLength(json, "utf8"),
    };
  },
  defaultThresholds: () => parsed<Wire.Thresholds>(napi.defaultThresholds()),
  minerVersion: napi.minerVersion,
  minerPlan: (
    piece: EncodedPiece,
    thresholds: Wire.Thresholds,
    checkpoint: Wire.MinerCheckpoint | null,
    triage: Wire.TriagePolicy,
  ) =>
    parsed<Wire.MinerPlan>(
      napi.minerPlan(
        piece,
        JSON.stringify(thresholds),
        checkpoint ? JSON.stringify(checkpoint) : undefined,
        triage,
      ),
    ),
  minerPrompt: (
    piece: EncodedPiece,
    part: Wire.Part,
    prev: Wire.Record | null,
  ) =>
    parsed<Wire.Prompt>(
      napi.minerPrompt(
        piece,
        JSON.stringify(part),
        prev ? JSON.stringify(prev) : undefined,
      ),
    ),
  /** The Miner's `asked`th answer to a part; throws when the last one holds no JSON object. */
  minerAnswer: (
    asked: number,
    answer: string,
    piece: EncodedPiece,
    part: Wire.Part,
    prev: Wire.Record | null,
    idFloor: Wire.NextIds | null,
  ) =>
    parsed<Wire.MinerAnswer>(
      napi.minerAnswer(
        asked,
        answer,
        piece,
        JSON.stringify(part),
        prev ? JSON.stringify(prev) : undefined,
        idFloor ? JSON.stringify(idFloor) : undefined,
      ),
    ),
  /**
   * One step of a run (`nocturne_core::run`): what the job just did, on the run and the
   * attempt's memo the step before gave, both kept as the core's JSON. An `embedded` event's
   * vectors go packed in one `Float32Array` beside the JSON: as JSON numbers, a run's
   * vectors would outgrow the longest string V8 builds.
   */
  runAdvance: (
    event: Wire.RunEvent,
    held: { run: string | null; memo?: string },
    vectors?: Float32Array,
  ) => {
    const step = napi.runAdvance(
      JSON.stringify(event),
      held.run ?? undefined,
      held.memo,
      vectors,
    );
    return {
      run: step.run ?? null,
      memo: step.memo,
      commands: parsed<Wire.RunCommand[]>(step.commands),
    };
  },
  curatorPlan: (request: Wire.PlanRequest, teamPeople: number) =>
    parsed<Wire.Plan>(napi.curatorPlan(JSON.stringify(request), teamPeople)),
  /** What still stands of a restored scope's feedback, given every label. */
  standingFeedback: (labels: Wire.Label[], held: Wire.ScopeFeedback) =>
    parsed<Wire.ScopeFeedback>(
      napi.standingFeedback(JSON.stringify(labels), JSON.stringify(held)),
    ),
  scopeEvidence: (request: Wire.ScopeEvidenceRequest) =>
    parsed<Wire.ScopeEvidence>(napi.scopeEvidence(JSON.stringify(request))),
  runSeen: (request: Wire.SeenRequest) =>
    parsed<string[]>(napi.runSeen(JSON.stringify(request))),
  /** What each person's own scope is told the run already proposed. */
  runProposals: (request: Wire.RunProposalsRequest) =>
    parsed<Record<string, Wire.CuratorRunProposal[]>>(
      napi.runProposals(JSON.stringify(request)),
    ),
  /** Which of a scope's insights their open proposals still answer, and which the agent is told. */
  settlePending: (request: Wire.PendingRequest) =>
    parsed<Wire.PendingSettled>(napi.settlePending(JSON.stringify(request))),
  /** How often the repository's sessions loaded each of its rule files and skills. */
  guidance: (request: Wire.GuidanceRequest) =>
    parsed<Wire.Guidance>(napi.guidance(JSON.stringify(request))),
  /** The rule sections a repository's sessions had no use for, as insights. */
  loadInsights: (request: Wire.LoadRequest, teamPeople: number) =>
    parsed<Wire.RunInsight[]>(
      napi.loadInsights(JSON.stringify(request), teamPeople),
    ),
  /** A policy's text with a draft's rules before its own. */
  policyWithRules: (policy: string, draft: Wire.PolicyDraft) =>
    napi.policyWithRules(policy, JSON.stringify(draft)),
  /** The scope's earlier proposals people decided on, as files for its agent. */
  history: (request: Wire.HistoryRequest) =>
    parsed<Wire.History>(napi.history(JSON.stringify(request))),
  /** A rationale as a brief quotes it: one line, cut short. */
  excerpt: napi.excerpt,
  curatorDecisions: (request: Wire.DecisionsRequest) =>
    parsed<Wire.Decision[]>(napi.curatorDecisions(JSON.stringify(request))),
  checkoutIndex: (input: Wire.CheckoutIndexRequest) =>
    parsed<Wire.CheckoutIndex>(napi.checkoutIndex(JSON.stringify(input))),
  /** One step of a Curator tool call: its answer, or the facts it needs first. */
  curatorTool: (request: Wire.ToolRequest, teamPeople: number) =>
    parsed<Wire.ToolStep>(
      napi.curatorTool(JSON.stringify(request), teamPeople),
    ),
  canonicalRepo: (input: Wire.CanonicalRepoRequest) =>
    parsed<Wire.CanonicalRepo | null>(
      napi.canonicalRepo(JSON.stringify(input)),
    ),
  frozenTargetHash: napi.frozenTargetHash,
  sinkPath: napi.sinkPath,
  applyEdits: (input: Wire.ApplyEditsRequest) =>
    parsed<Wire.ApplyEditsOutcome>(napi.applyEdits(JSON.stringify(input))),
  personAlias: (userId: string) =>
    parsed<Wire.PersonAlias>(napi.personAlias(userId)),
  decisionSpec: () => parsed<Wire.DecisionSpec>(napi.decisionSpec()),
  parseDecisionAnswers: (input: Wire.AnswersRequest) =>
    parsed<Wire.AnswersOutcome>(
      napi.parseDecisionAnswers(JSON.stringify(input)),
    ),
  /** How a run ends once its Curator's scopes have. */
  curatorEnd: (scopes: Wire.ScopeEnd[]) =>
    parsed<Wire.CuratorEnd>(napi.curatorEnd(JSON.stringify(scopes))),
  triagePlan: (input: Wire.TriageRequest) =>
    parsed<Wire.TriagePlan>(napi.triagePlan(JSON.stringify(input))),
  triageSettle: (input: Wire.TriageSettle) =>
    parsed<Wire.PieceTriage>(napi.triageSettle(JSON.stringify(input))),
  scoreAsk: (input: Wire.ScoreAskRequest) =>
    parsed<Wire.ScoreAsk>(napi.scoreAsk(JSON.stringify(input))),
  scoreSettle: (input: Wire.ScoreSettle) =>
    parsed<Wire.DecisionScore>(napi.scoreSettle(JSON.stringify(input))),
  /** The positions of `keys` in the review order. */
  reviewOrder: (keys: Wire.ReviewKey<string>[]) =>
    napi.reviewOrder(JSON.stringify(keys)),
};

/** The numbers of the Nocturne's decisions a host reads, asked of the core once. */
export function nocturneDecisionSpec(): Wire.DecisionSpec {
  spec ??= nocturneCore.decisionSpec();
  return spec;
}
let spec: Wire.DecisionSpec | undefined;

/** A decision call's answers to `questions`, read and checked by the core. */
export function nocturneDecisionAnswers(
  questions: Wire.Questions,
): (answers: Record<string, unknown>) => AnswersParse<Wire.Answers> {
  return (answers) => {
    const outcome = nocturneCore.parseDecisionAnswers({ questions, answers });
    return "answers" in outcome
      ? { ok: true, value: outcome.answers }
      : { ok: false, message: outcome.malformed };
  };
}

/** A proposal's edit as the core reads it: an empty `old` adds `new` at the end. */
export function wireEdit(edit: Wire.EditPart): Wire.Edit {
  return edit.old === ""
    ? { append: { text: edit.new } }
    : { replace: { anchor: edit.old, with: edit.new } };
}

function parsed<T>(output: string): T {
  return JSON.parse(output) as T;
}
