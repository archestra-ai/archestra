import * as napi from "@archestra/dreamer-rs";
import type * as Wire from "@archestra/dreamer-rs/wire";

/**
 * The dreamer core (`@archestra/dreamer-rs`) typed by its generated wire
 * types (`wire.d.ts`): each call stringifies its input and parses its output
 * here, once.
 */
export const dreamerCore = {
  readSession: (sessionId: string, file: Buffer) =>
    parsed<Wire.Session[]>(
      napi.sessionPieces(napi.readClaudeCodeSession(sessionId, file)),
    ),
  defaultThresholds: () => parsed<Wire.Thresholds>(napi.defaultThresholds()),
  minerVersion: napi.minerVersion,
  minerPlan: (
    piece: Wire.Session,
    thresholds: Wire.Thresholds,
    checkpoint: Wire.MinerCheckpoint | null,
  ) =>
    parsed<Wire.MinerPlan>(
      napi.minerPlan(
        JSON.stringify(piece),
        JSON.stringify(thresholds),
        checkpoint ? JSON.stringify(checkpoint) : undefined,
      ),
    ),
  minerPrompt: (
    piece: Wire.Session,
    part: Wire.Part,
    prev: Wire.Record | null,
  ) =>
    parsed<Wire.Prompt>(
      napi.minerPrompt(
        JSON.stringify(piece),
        JSON.stringify(part),
        prev ? JSON.stringify(prev) : undefined,
      ),
    ),
  /** Throws when the answer holds no JSON object. */
  parseMinerAnswer: (
    answer: string,
    piece: Wire.Session,
    part: Wire.Part,
    prev: Wire.Record | null,
    idFloor: Wire.NextIds | null,
  ) =>
    parsed<Wire.MinerOutcome>(
      napi.parseMinerAnswer(
        answer,
        JSON.stringify(piece),
        JSON.stringify(part),
        prev ? JSON.stringify(prev) : undefined,
        idFloor ? JSON.stringify(idFloor) : undefined,
      ),
    ),
  recordEntries: (record: Wire.Record, origin: Wire.EntryOrigin) =>
    parsed<Wire.Entry[]>(
      napi.recordEntries(JSON.stringify(record), JSON.stringify(origin)),
    ),
  lanesPlan: (input: Wire.LanesPlanRequest) =>
    parsed<Wire.LanesPlanOutcome>(napi.lanesPlan(JSON.stringify(input))),
  /** A lane's core state stays the core's JSON string: the run stores it as is. */
  grouperStart: (input: Wire.GrouperLaneInput): string =>
    napi.grouperStart(JSON.stringify(input)),
  grouperNextCall: (state: string) =>
    parsed<Wire.Call | null>(napi.grouperNextCall(state)),
  grouperApply: napi.grouperApply,
  grouperFinish: (state: string) =>
    parsed<Wire.GrouperLaneOutput>(napi.grouperFinish(state)),
  lanesReconcile: (
    plan: Wire.LanePlan,
    outputs: Wire.GrouperLaneOutput[],
    thresholds: Wire.Thresholds,
  ) =>
    parsed<Wire.GroupedInsight[]>(
      napi.lanesReconcile(
        JSON.stringify(plan),
        JSON.stringify(outputs),
        JSON.stringify(thresholds),
      ),
    ),
  corpusEvaluate: (input: Wire.CorpusRequest) =>
    parsed<Wire.CorpusAnswer[]>(napi.corpusEvaluate(JSON.stringify(input))),
  weigh: (input: Wire.WeightInputs) =>
    parsed<Wire.WeighAnswer>(napi.weigh(JSON.stringify(input))),
  eligibility: (input: Wire.EligibilityRequest) =>
    parsed<Wire.Eligibility>(napi.eligibility(JSON.stringify(input))),
  evidenceFiles: (input: Wire.EvidenceInput) =>
    parsed<Wire.EvidenceOutput>(napi.evidenceFiles(JSON.stringify(input))),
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
  canonicalRepo: (input: Wire.CanonicalRepoRequest) =>
    parsed<Wire.CanonicalRepo | null>(
      napi.canonicalRepo(JSON.stringify(input)),
    ),
  frozenTargetHash: napi.frozenTargetHash,
  personAlias: (userId: string) =>
    parsed<Wire.PersonAlias>(napi.personAlias(userId)),
};

function parsed<T>(output: string): T {
  return JSON.parse(output) as T;
}
