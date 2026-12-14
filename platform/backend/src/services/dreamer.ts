import { calculatePaginationMeta } from "@archestra/shared";
import { userHasPermission } from "@/auth/utils";
import config from "@/config";
import DreamerInsightModel from "@/models/dreamer-insight";
import DreamerLabelModel from "@/models/dreamer-label";
import DreamerLessonModel from "@/models/dreamer-lesson";
import DreamerProposalModel from "@/models/dreamer-proposal";
import DreamerRecordModel from "@/models/dreamer-record";
import DreamerRunModel from "@/models/dreamer-run";
import type { DreamerViewer } from "@/models/dreamer-visibility";
import { ApiError } from "@/types";
import type {
  DreamerComparison,
  DreamerEntry,
  DreamerInsight,
  DreamerInsightDetail,
  DreamerLabel,
  DreamerLabelTarget,
  DreamerLabelValue,
  DreamerLesson,
  DreamerLessonDetail,
  DreamerProposal,
  DreamerProposalDetail,
  DreamerRecord,
  DreamerRecordInput,
  DreamerRun,
} from "@/types/dreamer";

/** Who is calling: every dreamer operation is scoped to both. */
type DreamerCaller = { userId: string; organizationId: string };

type RecordRow = Awaited<
  ReturnType<typeof DreamerRecordModel.findEntrySources>
>[number];
type InsightRow = Awaited<
  ReturnType<typeof DreamerInsightModel.findByIds>
>[number];
type LessonRow = Awaited<
  ReturnType<typeof DreamerLessonModel.findByIds>
>[number];
type ProposalRow = Awaited<
  ReturnType<typeof DreamerProposalModel.findAll>
>[number];
type EntryRef = { recordId: string; entryId: string };

/**
 * Dreamer: each person's CLI sends one record per coding session; a server
 * job (not part of this service yet) groups their tasks and problems into
 * insights, finds lessons in them and writes proposals. This service stores
 * the records and serves the chain to the people allowed to see it; the
 * visibility rule itself lives in `models/dreamer-visibility.ts`.
 */
class DreamerService {
  /** Turned on per deployment. */
  get isAvailable(): boolean {
    return config.dreamer.enabled;
  }

  async saveRecords(params: {
    caller: DreamerCaller;
    records: DreamerRecordInput[];
  }) {
    return DreamerRecordModel.upsertMany({
      ...params.caller,
      records: params.records,
    });
  }

  async listRecords(params: {
    caller: DreamerCaller;
    all?: boolean;
    limit: number;
    offset: number;
  }) {
    const { rows, total } = await DreamerRecordModel.findPage({
      viewer: await this.viewer(params.caller, params.all === true),
      limit: params.limit,
      offset: params.offset,
    });
    return {
      data: rows,
      pagination: calculatePaginationMeta(total, params),
    };
  }

  async getRecord(params: {
    caller: DreamerCaller;
    id: string;
  }): Promise<DreamerRecord> {
    const record = await DreamerRecordModel.findById({
      viewer: await this.viewer(params.caller, true),
      id: params.id,
    });
    if (!record) throw new ApiError(404, "Record not found");
    return record;
  }

  async listRuns(params: { caller: DreamerCaller }): Promise<DreamerRun[]> {
    return DreamerRunModel.findAll({
      organizationId: params.caller.organizationId,
    });
  }

  async getRun(params: {
    caller: DreamerCaller;
    id: string;
  }): Promise<DreamerRun> {
    const run = await DreamerRunModel.findById({
      organizationId: params.caller.organizationId,
      id: params.id,
    });
    if (!run) throw new ApiError(404, "Run not found");
    return run;
  }

  async listInsights(params: {
    caller: DreamerCaller;
    all?: boolean;
    runId?: string;
  }): Promise<DreamerInsight[]> {
    const rows = await DreamerInsightModel.findAll({
      viewer: await this.viewer(params.caller, params.all === true),
      runId: params.runId,
    });
    return this.insightsWithLabels(params.caller.organizationId, rows);
  }

  async getInsight(params: {
    caller: DreamerCaller;
    id: string;
  }): Promise<DreamerInsightDetail> {
    const viewer = await this.viewer(params.caller, true);
    const row = await DreamerInsightModel.findById({ viewer, id: params.id });
    if (!row) throw new ApiError(404, "Insight not found");
    const [insight] = await this.insightDetails({
      viewer,
      rows: [row],
      team: row.repo !== null,
    });
    return insight;
  }

  async listLessons(params: {
    caller: DreamerCaller;
    all?: boolean;
    runId?: string;
    compareRunId?: string;
  }): Promise<DreamerLesson[]> {
    const viewer = await this.viewer(params.caller, params.all === true);
    const runs = runsToRead(params);
    const rows = await DreamerLessonModel.findAll({
      viewer,
      runIds: runs.read,
    });
    const lessons = compareRuns(rows, runs);
    return this.withLabels(params.caller.organizationId, "lesson", lessons);
  }

  async getLesson(params: {
    caller: DreamerCaller;
    id: string;
  }): Promise<DreamerLessonDetail> {
    const viewer = await this.viewer(params.caller, true);
    const row = await DreamerLessonModel.findById({ viewer, id: params.id });
    if (!row) throw new ApiError(404, "Lesson not found");
    const [lesson] = await this.lessonDetails({
      viewer,
      rows: [row],
      team: row.scope === "team",
    });
    return lesson;
  }

  async listProposals(params: {
    caller: DreamerCaller;
    all?: boolean;
    runId?: string;
    compareRunId?: string;
  }): Promise<DreamerProposal[]> {
    const viewer = await this.viewer(params.caller, params.all === true);
    const runs = runsToRead(params);
    const rows = await DreamerProposalModel.findAll({
      viewer,
      runIds: runs.read,
    });
    const proposals = compareRuns(rows, runs).map(withoutInsightIds);
    return this.withLabels(params.caller.organizationId, "proposal", proposals);
  }

  async getProposal(params: {
    caller: DreamerCaller;
    id: string;
  }): Promise<DreamerProposalDetail> {
    const viewer = await this.viewer(params.caller, true);
    const row = await DreamerProposalModel.findById({ viewer, id: params.id });
    if (!row) throw new ApiError(404, "Proposal not found");
    const [proposal] = await this.withLabels(
      params.caller.organizationId,
      "proposal",
      [withoutInsightIds(row)],
    );
    const lessons = await this.lessonDetails({
      viewer,
      rows: await DreamerLessonModel.findByIds({
        organizationId: viewer.organizationId,
        ids: row.lessonIds,
      }),
      team: row.scope === "team",
    });
    return { ...proposal, lessons };
  }

  /**
   * Set an item's label for everyone. Bad needs feedback: what is wrong with
   * the item. The caller must be able to see the item.
   */
  async setLabel(params: {
    caller: DreamerCaller;
    targetType: DreamerLabelTarget;
    targetId: string;
    label: DreamerLabelValue;
    feedback: string;
  }) {
    if (params.label === "bad" && params.feedback.trim() === "") {
      throw new ApiError(400, "Say what is wrong with it to mark it Bad");
    }
    await this.requireLabelTarget(params);
    return DreamerLabelModel.upsert({
      organizationId: params.caller.organizationId,
      targetType: params.targetType,
      targetId: params.targetId,
      label: params.label,
      feedback: params.feedback.trim(),
      userId: params.caller.userId,
    });
  }

  async deleteLabel(params: {
    caller: DreamerCaller;
    targetType: DreamerLabelTarget;
    targetId: string;
  }): Promise<void> {
    await this.requireLabelTarget(params);
    await DreamerLabelModel.delete({
      organizationId: params.caller.organizationId,
      targetType: params.targetType,
      targetId: params.targetId,
    });
  }

  /**
   * The caller as a viewer. They see everyone's items only with
   * `dreamer:admin`, and on a list only when they ask for them.
   */
  private async viewer(
    caller: DreamerCaller,
    wantsAll: boolean,
  ): Promise<DreamerViewer> {
    const seesAll =
      wantsAll &&
      (await userHasPermission(
        caller.userId,
        caller.organizationId,
        "dreamer",
        "admin",
      ));
    return { ...caller, seesAll };
  }

  /** The item a label is set on, when the caller may see it. */
  private async requireLabelTarget(params: {
    caller: DreamerCaller;
    targetType: DreamerLabelTarget;
    targetId: string;
  }): Promise<void> {
    const viewer = await this.viewer(params.caller, true);
    const find = {
      insight: DreamerInsightModel.findById,
      lesson: DreamerLessonModel.findById,
      proposal: DreamerProposalModel.findById,
    }[params.targetType];
    if (!(await find({ viewer, id: params.targetId }))) {
      throw new ApiError(404, `The ${params.targetType} was not found`);
    }
  }

  /**
   * Lessons with their insights and entries. Entries are shown as an item of
   * the given scope lets the viewer see them (the item the viewer opened).
   */
  private async lessonDetails(params: {
    viewer: DreamerViewer;
    rows: LessonRow[];
    team: boolean;
  }): Promise<DreamerLessonDetail[]> {
    const { viewer, rows, team } = params;
    const lessons = await this.withLabels(
      viewer.organizationId,
      "lesson",
      rows,
    );
    const insights = await this.insightDetails({
      viewer,
      rows: await DreamerInsightModel.findByIds({
        organizationId: viewer.organizationId,
        ids: [...new Set(rows.flatMap((row) => row.insightIds))],
      }),
      team,
    });
    const refs = await DreamerLessonModel.findEntryRefs(
      rows.map((row) => row.id),
    );
    const entries = await this.resolveEntries({ viewer, refs, team });
    return lessons.map((lesson) => ({
      ...lesson,
      insights: insights.filter((insight) =>
        lesson.insightIds.includes(insight.id),
      ),
      entries: pickEntries(
        entries,
        refs.filter((ref) => ref.lessonId === lesson.id),
      ),
    }));
  }

  /** Insights with their entries, shown as an item of the given scope. */
  private async insightDetails(params: {
    viewer: DreamerViewer;
    rows: InsightRow[];
    team: boolean;
  }): Promise<DreamerInsightDetail[]> {
    const { viewer, rows, team } = params;
    const insights = await this.insightsWithLabels(viewer.organizationId, rows);
    const refs = await DreamerInsightModel.findEntryRefs(
      rows.map((row) => row.id),
    );
    const entries = await this.resolveEntries({ viewer, refs, team });
    return insights.map((insight) => ({
      ...insight,
      entries: pickEntries(
        entries,
        refs.filter((ref) => ref.insightId === insight.id),
      ),
    }));
  }

  private async insightsWithLabels(
    organizationId: string,
    rows: InsightRow[],
  ): Promise<DreamerInsight[]> {
    return this.withLabels(
      organizationId,
      "insight",
      rows.map((row) => ({
        ...row,
        scope: row.repo === null ? ("personal" as const) : ("team" as const),
      })),
    );
  }

  /** The tasks and problems the refs name, from records the viewer may see. */
  private async resolveEntries(params: {
    viewer: DreamerViewer;
    refs: EntryRef[];
    team: boolean;
  }): Promise<Map<string, DreamerEntry>> {
    const records = await DreamerRecordModel.findEntrySources({
      viewer: params.viewer,
      ids: [...new Set(params.refs.map((ref) => ref.recordId))],
      team: params.team,
    });
    const entries = new Map<string, DreamerEntry>();
    for (const ref of params.refs) {
      const record = records.find((row) => row.id === ref.recordId);
      const entry = record ? toEntry(record, ref.entryId) : null;
      if (entry) entries.set(entryKey(ref), entry);
    }
    return entries;
  }

  /** The items, each with its current label (one query). */
  private async withLabels<T extends { id: string }>(
    organizationId: string,
    targetType: DreamerLabelTarget,
    items: T[],
  ): Promise<Array<T & { label: DreamerLabel | null }>> {
    const labels = await DreamerLabelModel.findForTargets({
      organizationId,
      targetType,
      targetIds: items.map((item) => item.id),
    });
    return items.map((item) => {
      const found = labels.find((label) => label.targetId === item.id);
      return {
        ...item,
        label: found
          ? {
              label: found.label,
              feedback: found.feedback,
              userId: found.userId,
              userName: found.userName,
              updatedAt: found.updatedAt,
            }
          : null,
      };
    });
  }
}

export const dreamerService = new DreamerService();

// === internal ===

/**
 * Which runs a lesson or proposal list reads: the run asked for (or every
 * run), and the run it is compared with.
 */
function runsToRead(params: { runId?: string; compareRunId?: string }): {
  read?: string[];
  runId?: string;
  compareRunId?: string;
} {
  if (params.compareRunId === undefined) {
    return { read: params.runId === undefined ? undefined : [params.runId] };
  }
  if (params.runId === undefined) {
    throw new ApiError(400, "Comparing needs the run to compare: set runId");
  }
  return {
    read: [params.runId, params.compareRunId],
    runId: params.runId,
    compareRunId: params.compareRunId,
  };
}

/**
 * Marks each lesson or proposal of the run against the compared run, and
 * adds the compared run's items that are gone.
 *
 * The rule, kept simple on purpose: two items are the same when they have
 * the same change kind and rest on the same set of insights (a proposal on
 * the insights of its lessons). Insights live across runs, so the same
 * insight id in two runs is the same group of evidence; the text a run
 * writes for a lesson or proposal is free to differ. An item of the run with
 * a same item in the compared run is `same`, one without is `new`, and an
 * item of the compared run with no same item in the run is `gone`.
 */
function compareRuns<
  T extends { runId: string; changeKind: string; insightIds: string[] },
>(
  rows: T[],
  runs: { runId?: string; compareRunId?: string },
): Array<T & { comparison?: DreamerComparison }> {
  if (runs.compareRunId === undefined) return rows;
  const current = rows.filter((row) => row.runId === runs.runId);
  const previous = rows.filter((row) => row.runId === runs.compareRunId);
  const currentKeys = new Set(current.map(comparisonKey));
  const previousKeys = new Set(previous.map(comparisonKey));
  return [
    ...current.map((row) => ({
      ...row,
      comparison: previousKeys.has(comparisonKey(row))
        ? ("same" as const)
        : ("new" as const),
    })),
    ...previous
      .filter((row) => !currentKeys.has(comparisonKey(row)))
      .map((row) => ({ ...row, comparison: "gone" as const })),
  ];
}

function comparisonKey(row: {
  changeKind: string;
  insightIds: string[];
}): string {
  return `${row.changeKind}:${[...row.insightIds].sort().join(",")}`;
}

/** A proposal as the API shows it: its insights come through its lessons. */
function withoutInsightIds<T extends ProposalRow>(
  row: T,
): Omit<T, "insightIds"> {
  const { insightIds: _, ...proposal } = row;
  return proposal;
}

function entryKey(ref: EntryRef): string {
  return `${ref.recordId}:${ref.entryId}`;
}

/** The refs' entries that resolved, in the refs' order. */
function pickEntries(
  entries: Map<string, DreamerEntry>,
  refs: EntryRef[],
): DreamerEntry[] {
  return refs.flatMap((ref) => entries.get(entryKey(ref)) ?? []);
}

/**
 * A record's task or problem as the API shows it. Null when the record no
 * longer has it: a record sent again may name its entries differently.
 */
function toEntry(record: RecordRow, entryId: string): DreamerEntry | null {
  const source = {
    recordId: record.id,
    entryId,
    sessionId: record.sessionId,
    title: record.title,
    day: record.day,
    repo: record.repo,
    userId: record.userId,
    userName: record.userName,
  };
  const task = record.tasks.find((item) => item.id === entryId);
  if (task) {
    return {
      ...source,
      kind: "task",
      text: task.did,
      quote: null,
      skill: task.skill ?? null,
      needed: null,
      steps: task.steps ?? [],
    };
  }
  const problem = record.problems.find((item) => item.id === entryId);
  if (problem) {
    return {
      ...source,
      kind: "problem",
      text: problem.what,
      quote: problem.quote ?? null,
      skill: problem.skill ?? null,
      needed: problem.needed ?? null,
      steps: [],
    };
  }
  return null;
}
