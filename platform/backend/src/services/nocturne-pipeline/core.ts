import * as napi from "@archestra/nocturne-rs";
import type * as Wire from "@archestra/nocturne-rs/wire";
import type { AnswersParse } from "@/decisions/transport";

/**
 * A session piece as the core reads it, encoded once for every call about
 * the piece: its events may run to megabytes.
 */
export type EncodedPiece = string & { readonly __brand: "EncodedPiece" };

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
      pieces: parsed<Wire.Session[]>(json),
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
  /** Throws when the answer holds no JSON object. */
  parseMinerAnswer: (
    answer: string,
    piece: EncodedPiece,
    part: Wire.Part,
    prev: Wire.Record | null,
    idFloor: Wire.NextIds | null,
  ) =>
    parsed<Wire.MinerOutcome>(
      napi.parseMinerAnswer(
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
  corpusEvaluate: (input: Wire.CorpusRequest) =>
    parsed<Wire.CorpusAnswer[]>(napi.corpusEvaluate(JSON.stringify(input))),
  weigh: (input: Wire.WeightInputs) =>
    parsed<Wire.WeighAnswer>(napi.weigh(JSON.stringify(input))),
  eligibility: (input: Wire.EligibilityRequest) =>
    parsed<Wire.Eligibility>(napi.eligibility(JSON.stringify(input))),
  evidenceFiles: (input: Wire.EvidenceInput) =>
    parsed<Wire.EvidenceOutput>(napi.evidenceFiles(JSON.stringify(input))),
  /** A scope's brief insights in the agent's order, and the text of `INDEX.md`. */
  curatorBrief: <T extends Wire.InsightIndexFacts>(insights: T[]) =>
    parsed<{ insights: T[]; index: string }>(
      napi.curatorBrief(JSON.stringify(insights)),
    ),
  checkoutIndex: (input: Wire.CheckoutIndexRequest) =>
    parsed<Wire.CheckoutIndex>(napi.checkoutIndex(JSON.stringify(input))),
  checkoutBasePath: (input: Wire.CheckoutBasePathRequest) =>
    parsed<Wire.RepoPath | null>(napi.checkoutBasePath(JSON.stringify(input))),
  groundingLookups: (grounding: Wire.Grounding[]) =>
    parsed<Wire.Lookup[]>(napi.groundingLookups(JSON.stringify(grounding))),
  sinkLedgerNew: () => parsed<Wire.SinkLedger>(napi.sinkLedgerNew()),
  sinkResolve: (input: Wire.SinkResolveRequest) =>
    parsed<Wire.SinkResolveOutcome>(napi.sinkResolve(JSON.stringify(input))),
  sinkSubmit: (input: Wire.SinkSubmitRequest) =>
    parsed<Wire.SinkSubmitAnswer>(napi.sinkSubmit(JSON.stringify(input))),
  laterEditCheck: (input: Wire.BlameCheck) =>
    parsed<Wire.Rejected | null>(napi.laterEditCheck(JSON.stringify(input))),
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
