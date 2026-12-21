import * as napi from "@archestra/nocturne-rs";
import type * as Wire from "@archestra/nocturne-rs/wire";
import type { AnswersParse } from "@/decisions/transport";

/**
 * A session piece as the core reads it, encoded once for every call about
 * the piece: its events may run to megabytes.
 */
export type EncodedPiece = string & { readonly __brand: "EncodedPiece" };

/** The lane plan's input, but which pass it is. */
type LanesInput = Omit<Wire.LanesRequest, "embeddings">;

/** A pool item's vector, as the embedding model gave it. */
export type ItemVector = { id: Wire.PoolId; vector: Float32Array };

/**
 * The nocturne core (`@archestra/nocturne-rs`) typed by its generated wire
 * types (`wire.d.ts`): each call stringifies its input and parses its output
 * here, once.
 */
export const nocturneCore = {
  advanceRun: (command: Wire.RunCommand, event: Wire.RunEvent) =>
    parsed<Wire.RunCommand>(
      napi.advanceRun(JSON.stringify(command), JSON.stringify(event)),
    ),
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
  finishCuration: (scopes: Wire.ScopeStatus[]) =>
    parsed<Wire.CuratorNotice>(napi.finishCuration(JSON.stringify(scopes))),
  checkSubmission: (state: Wire.Submission) =>
    parsed<Wire.SubmissionCommand>(napi.checkSubmission(JSON.stringify(state))),
  reviewPiece: (piece: EncodedPiece, state: Wire.ReviewState) =>
    parsed<Wire.ReviewCommand>(napi.reviewPiece(piece, JSON.stringify(state))),
  minerConcurrency: napi.minerConcurrency,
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
  recordEntries: (record: Wire.Record, origin: Wire.EntryOrigin) =>
    parsed<Wire.Entry[]>(
      napi.recordEntries(JSON.stringify(record), JSON.stringify(origin)),
    ),
  /**
   * Throws `ARCHESTRA_NOCTURNE_LANE_TOO_LARGE` for an item too large for a call alone. The
   * final pass's vectors go packed in one `Float32Array` beside the JSON: as JSON numbers,
   * a run's vectors would outgrow the longest string V8 builds.
   */
  lanesPlan: (input: LanesInput, embeddings: "pending" | ItemVector[]) => {
    if (embeddings === "pending") {
      return parsed<Wire.LanesOutcome>(napi.lanesPlan(JSON.stringify(input)));
    }
    const values = new Float32Array(
      embeddings.reduce((sum, { vector }) => sum + vector.length, 0),
    );
    let offset = 0;
    for (const { vector } of embeddings) {
      values.set(vector, offset);
      offset += vector.length;
    }
    const request: Wire.LanesRequest = {
      ...input,
      embeddings: {
        final: embeddings.map(({ id, vector }) => ({ id, len: vector.length })),
      },
    };
    return parsed<Wire.LanesOutcome>(
      napi.lanesPlan(JSON.stringify(request), values),
    );
  },
  /** A lane's core state stays the core's JSON string: the run stores it as is. */
  afterTriage: (input: Wire.TriagedReview) =>
    parsed<Wire.ReviewAction>(napi.afterTriage(JSON.stringify(input))),
  minerRejected: (input: Wire.MinerAttempt) =>
    parsed<Wire.MinerCommand>(napi.minerRejected(JSON.stringify(input))),
  grouperConcurrency: napi.grouperConcurrency,
  prepareLanes: (
    plan: Wire.LanePlan,
    entries: Wire.Entry[],
    active: Wire.LaneInsight[],
    thresholds: Wire.Thresholds,
  ) =>
    parsed<Record<string, string>>(
      napi.prepareLanes(
        JSON.stringify(plan),
        JSON.stringify(entries),
        JSON.stringify(active),
        JSON.stringify(thresholds),
      ),
    ),
  afterLanes: (
    active: Wire.LaneInsight[],
    changes: Wire.GroupedInsight[],
    ids: string[],
  ) =>
    parsed<Wire.RunInsight[]>(
      napi.afterLanes(JSON.stringify(active), JSON.stringify(changes), ids),
    ),
  grouperNextCall: (state: string) =>
    parsed<Wire.Call | null>(napi.grouperNextCall(state)),
  grouperApply: napi.grouperApply,
  grouperFinish: (state: string) =>
    parsed<Wire.GrouperLaneOutput>(napi.grouperFinish(state)),
  groupRejected: (input: Wire.GroupAttempt) =>
    parsed<Wire.GroupCommand>(napi.groupRejected(JSON.stringify(input))),
  planConsolidation: (input: Wire.Consolidation) =>
    parsed<Wire.ConsolidationCall[]>(
      napi.planConsolidation(JSON.stringify(input)),
    ),
  finishConsolidation: (
    items: Wire.RunInsight[],
    merges: Wire.ConsolidateMerge[],
  ) =>
    parsed<Wire.RunInsight[]>(
      napi.finishConsolidation(JSON.stringify(items), JSON.stringify(merges)),
    ),
  orderBrief: (items: Wire.WeightedInsight[]) =>
    parsed<Wire.WeightedInsight[]>(napi.orderBrief(JSON.stringify(items))),
  renderEvidenceIndex: (items: Wire.WeightedInsight[]) =>
    napi.renderEvidenceIndex(JSON.stringify(items)),
  grouperConsolidateApply: (
    insights: Wire.ConsolidateInsight[],
    answer: string,
  ) =>
    parsed<Wire.ConsolidateMerge[]>(
      napi.grouperConsolidateApply(JSON.stringify(insights), answer),
    ),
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
  bindTarget: (input: Wire.TargetBinding) =>
    parsed<Wire.TargetRef | string>(napi.bindTarget(JSON.stringify(input))),
  assignNames: (input: Wire.EntryNames) =>
    parsed<string[]>(napi.assignNames(JSON.stringify(input))),
  partitionSample: (input: Wire.History) =>
    parsed<Wire.Partition>(napi.partitionSample(JSON.stringify(input))),
  rememberEntries: (previous: string[], standing: Wire.Sample[]) =>
    parsed<string[]>(
      napi.rememberEntries(JSON.stringify(previous), JSON.stringify(standing)),
    ),
  limits: parsed<Wire.RunLimits>(napi.runLimits()),
  landedExcerpt: napi.landedExcerpt,
  planFeedback: (source: Wire.FeedbackSource) =>
    parsed<Wire.FeedbackPlan>(napi.planFeedback(JSON.stringify(source))),
  scopeLedger: (request: Wire.LedgerRequest) =>
    parsed<Wire.SinkLedger>(napi.scopeLedger(JSON.stringify(request))),
  windowInsights: (input: Wire.EvidenceWindow) =>
    parsed<Wire.Windowed[]>(napi.windowInsights(JSON.stringify(input))),
  planScopes: (input: Wire.ScopeRequest, teamPeople: number) =>
    parsed<Wire.ScopePlan[]>(
      napi.planScopes(JSON.stringify(input), teamPeople),
    ),
  planCandidate: (input: Wire.Candidate, teamPeople: number) =>
    parsed<Wire.CuratorPlan | null>(
      napi.planCandidate(JSON.stringify(input), teamPeople),
    ),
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

/** A command can only refer to payloads held by this run attempt. */
export function runItem<T>(items: ReadonlyMap<string, T>, id: string): T {
  const item = items.get(id);
  if (item === undefined)
    throw new Error("Nocturne command refers to a missing run item");
  return item;
}

function parsed<T>(output: string): T {
  return JSON.parse(output) as T;
}
