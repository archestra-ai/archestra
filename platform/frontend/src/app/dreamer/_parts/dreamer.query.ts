import { archestraApiClient, archestraApiSdk } from "@archestra/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { handleApiError, throwOnApiError, toApiError } from "@/lib/utils/api";

// The dreamer endpoints are not in the API reference, so the generated client
// has no functions or types for them. These types follow
// `backend/src/types/dreamer.ts`, with dates as the strings JSON carries.

export type DreamerRunStatus = "queued" | "running" | "done" | "failed";

export type DreamerRun = {
  id: string;
  /** The run's number in its organization: 1, 2, 3, ... */
  seq: number;
  status: DreamerRunStatus;
  /** The commit of the pipeline that made the run. */
  pipelineVersion: string;
  error: string | null;
  startedByUserId: string | null;
  startedByName: string | null;
  startedAt: string;
  finishedAt: string | null;
  /** The run reads only each person's this many newest sessions; null for all. */
  sessionsLimit: number | null;
  /** How many uploaded sessions the run took; null until it chose them. */
  sessions: number | null;
  /** How many of those sessions the Miner went through so far. */
  sessionsMined: number;
  /** The step the run is at; null before the Miner starts. */
  stage: "miner" | "grouper" | "curator" | null;
  /** How many model calls the run made so far. */
  callsDone: number;
};

export type DreamerChangeKind = "rule" | "skill_edit" | "new_skill" | "setup";
export type DreamerScope = "personal" | "team";
/** A problem people keep hitting, or a chore they keep doing by hand. */
export type DreamerInsightKind = "problem" | "chore";
export type DreamerSkipReason =
  | "already_covered"
  | "no_matching_sink"
  | "not_actionable"
  | "insufficient_audience"
  | "dismissed";
export type DreamerLabelTarget = "insight" | "proposal";
export type DreamerLabelValue = "good" | "bad";

/** The one label an item has: shared by everyone, the last writer's. */
export type DreamerLabel = {
  label: DreamerLabelValue;
  feedback: string;
  userId: string | null;
  userName: string | null;
  updatedAt: string;
};

/** A task or problem of a record, as an insight, lesson or proposal cites it. */
export type DreamerEntry = {
  recordId: string;
  entryId: string;
  kind: "task" | "problem";
  /** What the task did, or what the problem was. */
  text: string;
  quote: string | null;
  skill: string | null;
  needed: string | null;
  /** A task's steps; null for a problem. */
  steps: string | null;
  sessionId: string;
  title: string;
  day: string;
  repo: string;
  userId: string;
  userName: string;
};

export type DreamerInsight = {
  id: string;
  what: string;
  /** Null for an insight from before insights had kinds. */
  kind: DreamerInsightKind | null;
  /** The Grouper's account of it; empty for one from before descriptions. */
  description: string;
  scope: DreamerScope;
  repo: string | null;
  createdRunId: string | null;
  updatedRunId: string | null;
  createdAt: string;
  updatedAt: string;
  label: DreamerLabel | null;
};

/** An insight as the insights list shows it, counted as the viewer may see it. */
export type DreamerInsightSummary = DreamerInsight & {
  taskCount: number;
  problemCount: number;
  /** The sessions its entries come from: a session cut at its compactions is one. */
  sessions: number;
  /** The pieces (session records) its entries come from. */
  pieces: number;
  /** The pieces the run that last changed it went through; null when that run made no proposal. */
  corpusPieces: number | null;
  /** The proposals made from it. */
  proposalCount: number;
  /** The people its entries come from: all of them, not only those the viewer may see. */
  peopleCount: number;
};

type DreamerInsightDetail = DreamerInsightSummary & {
  entries: DreamerEntry[];
  /** Words of its entries the Grouper picked, of the entries the viewer may see. */
  quotes: { recordId: string; entryId: string; text: string }[];
  proposals: DreamerProposal[];
  /** Why the last run that curated it proposed no change; null when it proposed one, or none curated it yet. */
  noChange: { reason: string; category: DreamerSkipReason | null } | null;
};

export type DreamerLesson = {
  id: string;
  runId: string;
  text: string;
  changeKind: DreamerChangeKind | "none";
  skill: string | null;
  scope: DreamerScope;
  whyNone: string | null;
  /** The curator's category of `whyNone`; null when it gave none. */
  whyNoneCategory: DreamerSkipReason | null;
  entries: DreamerEntry[];
};

/**
 * A Sink applies a proposal; `pull_request` opens one with a shared change,
 * and `archestra_cli` is the `archestra` program, which writes a personal
 * change to the person's own files.
 */
export type DreamerSinkId = "pull_request" | "archestra_cli";

/** A proposal's apply: which Sink took it, where it is, and its link. */
export type DreamerApply = {
  sink: DreamerSinkId;
  /** `undoing`: its Undo button was clicked, and it waits for the computer. */
  state: "running" | "done" | "failed" | "undoing";
  /** What the Sink made, such as the pull request; null until there is one. */
  url: string | null;
  /** Where its pull request was when last checked; null when it has none. */
  pullRequestState: "open" | "merged" | "closed" | null;
  /** Why it failed, or why the last undo of a done apply failed. */
  error: string | null;
  createdAt: string;
  updatedAt: string;
};

export type DreamerProposal = {
  id: string;
  runId: string;
  changeKind: DreamerChangeKind;
  scope: DreamerScope;
  repo: string | null;
  /** The file or skill the proposal changes. */
  target: string;
  /** The change itself, as the curator wrote it; its fields depend on `changeKind`. */
  body: Record<string, unknown>;
  /** The pieces (session records) its citations come from. */
  supportPieces: number;
  /** The pieces the run that made it went through. */
  corpusPieces: number;
  /** The people its entries come from, through its lessons and their insights: all of them. */
  peopleCount: number;
  lessonIds: string[];
  label: DreamerLabel | null;
  /**
   * The Sink that can apply it; null when none can, it is labeled bad, or a
   * newer proposal supersedes it.
   */
  sink: DreamerSinkId | null;
  /** Its last apply; null when nobody applied it. */
  apply: DreamerApply | null;
};

export type DreamerProposalDetail = DreamerProposal & {
  insights: (DreamerInsight & { lessons: DreamerLesson[] })[];
  /** The people the entries the reader may see come from. */
  people: { userId: string; name: string }[];
  /** The repos of those entries. */
  repos: string[];
};

export type DreamerRecordSummary = {
  id: string;
  sessionId: string;
  repo: string;
  project: string;
  day: string;
  title: string;
  promptsReviewed: number;
  minerVersion: string;
  userId: string;
  userName: string;
  createdAt: string;
  updatedAt: string;
  taskCount: number;
  problemCount: number;
};

/** The insight a task or problem of a record is in, when the viewer may see it. */
type DreamerEntryInsight = { id: string; what: string } | null;

export type DreamerTask = {
  id: string;
  did: string;
  skill: string | null;
  steps: string;
  insight: DreamerEntryInsight;
};

export type DreamerProblem = {
  id: string;
  what: string;
  quote: string | null;
  skill: string | null;
  needed: string | null;
  insight: DreamerEntryInsight;
};

type DreamerRecord = DreamerRecordSummary & {
  tasks: DreamerTask[];
  problems: DreamerProblem[];
};

type Paginated<T> = {
  data: T[];
  pagination: { total: number };
};

export function useDreamerRuns() {
  return useQuery({
    queryKey: dreamerKeys.runs,
    queryFn: async () => {
      const { data, error } = await archestraApiClient.get<{
        200: DreamerRun[];
      }>({ url: "/api/dreamer/runs" });
      throwOnApiError(error, { toastOnError: false });
      return data ?? [];
    },
    // A run takes minutes: read the list again until it ends.
    refetchInterval: (query) =>
      query.state.data?.some(isRunActive) ? RUN_REFRESH_MS : false,
  });
}

export function useStartDreamerRun() {
  const queryClient = useQueryClient();
  return useMutation({
    /** A run over each person's newest `sessions` sessions. */
    mutationFn: async (sessions: number) => {
      const { data, error } = await archestraApiClient.post<{
        200: DreamerRun;
      }>({ url: "/api/dreamer/runs", body: { sessions } });
      // A run already in progress (409) is told in the same toast.
      throwOnApiError(error);
      return data;
    },
    onSuccess: () => toast.success("Run started"),
    // A 409 means another member started or stopped a run meanwhile.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: dreamerKeys.runs }),
  });
}

export function useStopDreamerRun() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const { data, error } = await archestraApiClient.post<{
        200: DreamerRun;
      }>({ url: `/api/dreamer/runs/${id}/stop` });
      throwOnApiError(error);
      return data;
    },
    onSuccess: () => toast.success("Run stopped"),
    // A 409 means another member started or stopped a run meanwhile.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: dreamerKeys.runs }),
  });
}

export function useDreamerProposals(params: {
  runId: string | undefined;
  owner: string | undefined;
  enabled: boolean;
}) {
  return useQuery({
    queryKey: [...dreamerKeys.proposals, params.runId, params.owner],
    queryFn: async () => {
      const { data, error } = await archestraApiClient.get<{
        200: DreamerProposal[];
      }>({ url: "/api/dreamer/proposals", query: runItemsQuery(params) });
      throwOnApiError(error, { toastOnError: false });
      return data ?? [];
    },
    enabled: params.enabled,
    // A row's apply or undo that waits for the computer ends as soon as its
    // tray icon is done: look again until it is.
    refetchInterval: (query) =>
      query.state.data?.some((proposal) => waitsForComputer(proposal.apply))
        ? WAIT_CHECK_MS
        : false,
  });
}

/** How often a page looks again while an apply waits for the computer. */
const WAIT_CHECK_MS = 2_000;

function waitsForComputer(apply: DreamerApply | null | undefined): boolean {
  return (
    apply?.sink === "archestra_cli" &&
    (apply.state === "running" || apply.state === "undoing")
  );
}

export function useDreamerProposal(id: string) {
  return useQuery({
    queryKey: [...dreamerKeys.proposals, "detail", id],
    queryFn: async () => {
      const { data, error } = await archestraApiClient.get<{
        200: DreamerProposalDetail;
      }>({ url: `/api/dreamer/proposals/${id}` });
      throwOnApiError(error, { toastOnError: false, allowNotFound: true });
      return data ?? null;
    },
    // An apply that waits for the person's computer ends as soon as its
    // tray icon applies it: look again until it does.
    refetchInterval: (query) =>
      waitsForComputer(query.state.data?.apply) ? WAIT_CHECK_MS : false,
  });
}

export function useDreamerInsights(params: {
  runId: string | undefined;
  owner: string | undefined;
  enabled: boolean;
}) {
  return useQuery({
    queryKey: [...dreamerKeys.insights, params.runId, params.owner],
    queryFn: async () => {
      const { data, error } = await archestraApiClient.get<{
        200: DreamerInsightSummary[];
      }>({ url: "/api/dreamer/insights", query: runItemsQuery(params) });
      throwOnApiError(error, { toastOnError: false });
      return data ?? [];
    },
    enabled: params.enabled,
  });
}

export function useDreamerInsight(id: string) {
  return useQuery({
    queryKey: [...dreamerKeys.insights, "detail", id],
    queryFn: async () => {
      const { data, error } = await archestraApiClient.get<{
        200: DreamerInsightDetail;
      }>({ url: `/api/dreamer/insights/${id}` });
      throwOnApiError(error, { toastOnError: false, allowNotFound: true });
      return data ?? null;
    },
  });
}

/** The records the caller may read, the newest session day first. */
export function useDreamerRecords(params: {
  limit: number;
  offset: number;
  owner: string | undefined;
}) {
  return useQuery({
    queryKey: [
      ...dreamerKeys.records,
      params.limit,
      params.offset,
      params.owner,
    ],
    queryFn: async () => {
      const { data, error } = await archestraApiClient.get<{
        200: Paginated<DreamerRecordSummary>;
      }>({
        url: "/api/dreamer/records",
        query: {
          limit: params.limit,
          offset: params.offset,
          ...(params.owner && { owner: params.owner }),
        },
      });
      throwOnApiError(error, { toastOnError: false });
      return data ?? { data: [], pagination: { total: 0 } };
    },
  });
}

export function useDreamerRecord(id: string) {
  return useQuery({
    queryKey: [...dreamerKeys.records, "detail", id],
    queryFn: async () => {
      const { data, error } = await archestraApiClient.get<{
        200: DreamerRecord;
      }>({ url: `/api/dreamer/records/${id}` });
      throwOnApiError(error, { toastOnError: false, allowNotFound: true });
      return data ?? null;
    },
  });
}

/**
 * Apply a proposal with its Sink, such as opening its pull request. A
 * running or done apply comes back as it is; a failed one is tried again.
 */
export function useApplyDreamerProposal() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const { data, error } = await archestraApiClient.post<{
        200: DreamerApply;
      }>({ url: `/api/dreamer/proposals/${id}/apply` });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: (apply) => {
      if (apply?.state === "done") toast.success("Pull request opened");
      queryClient.invalidateQueries({ queryKey: dreamerKeys.proposals });
      queryClient.invalidateQueries({ queryKey: dreamerKeys.insights });
    },
  });
}

/**
 * Undo a personal change applied on the person's computer: the tray icon
 * there undoes it, and then the proposal can be applied again.
 */
export function useUndoDreamerProposal() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const { data, error } = await archestraApiClient.post<{
        200: DreamerApply;
      }>({ url: `/api/dreamer/proposals/${id}/undo` });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: dreamerKeys.proposals });
    },
  });
}

/** Mark an insight or proposal Good or Bad for everyone; Bad needs feedback. */
export function useSetDreamerLabel() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: {
      targetType: DreamerLabelTarget;
      targetId: string;
      label: DreamerLabelValue;
      feedback: string;
    }) => {
      const { data, error } = await archestraApiClient.put<{
        200: DreamerLabel;
      }>({
        url: "/api/dreamer/labels",
        body,
        headers: { "Content-Type": "application/json" },
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: () => {
      toast.success("Rating saved");
      queryClient.invalidateQueries({ queryKey: dreamerKeys.insights });
      queryClient.invalidateQueries({ queryKey: dreamerKeys.proposals });
    },
  });
}

/** Delete one of the caller's own records; its session is not stored again. */
export function useDeleteDreamerRecord() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const { error } = await archestraApiClient.delete<{
        200: { success: boolean };
      }>({ url: `/api/dreamer/records/${id}` });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
    },
    onSuccess: () => {
      toast.success("Record deleted");
      // Its tasks and problems leave every insight and proposal.
      queryClient.invalidateQueries({ queryKey: dreamerKeys.all });
    },
  });
}

export function isRunActive(run: DreamerRun): boolean {
  return run.status === "queued" || run.status === "running";
}

/** The thresholds of the steps; see `backend/src/types/dreamer.ts`. */
export type DreamerThresholds = {
  minPrompts: number;
  minMinutes: number;
  insightSessions: number;
  teamPeople: number;
};

/**
 * An LLM key and one of its models for each step. A null key is the
 * organization's default key and model; then the model is null too.
 */
export type DreamerPeople = {
  /** The caller's user id. */
  userId: string;
  admin: boolean;
  people: { userId: string; name: string }[];
};

export type DreamerSettingsInput = {
  minerLlmApiKeyId: string | null;
  minerModelId: string | null;
  runLlmApiKeyId: string | null;
  runModelId: string | null;
  /** One of the run's key's models; null for the run's model. */
  grouperModelId: string | null;
  /** Mine through OpenRouter's Batch API where the Miner's model allows it. */
  minerBatch: boolean;
  thresholds: DreamerThresholds;
};

export type DreamerSettings = DreamerSettingsInput & {
  defaultThresholds: DreamerThresholds;
  updatedAt: string | null;
};

/**
 * Whether the caller is a dreamer admin, and the people the owner filter
 * offers them (names anonymized but their own).
 */
export function useDreamerPeople() {
  return useQuery({
    queryKey: dreamerKeys.people,
    queryFn: async () => {
      const { data, error } = await archestraApiClient.get<{
        200: DreamerPeople;
      }>({ url: "/api/dreamer/people" });
      throwOnApiError(error, { toastOnError: false });
      return data ?? { userId: "", admin: false, people: [] };
    },
  });
}

/** How a curator scope's agent ended; null while it runs (or if it never ended). */
export type DreamerScopeOutcome =
  | {
      kind: "done";
      skipped: {
        insight_id: string;
        category: DreamerSkipReason;
        detail: string;
      }[];
    }
  | { kind: "failed"; reason: string };

/** A curator scope's trajectory as a run lists it. Dreamer admins only. */
export type DreamerTrajectorySummary = {
  id: string;
  /** `repo:<host/owner/repo>` or `personal:<user id>`. */
  scopeKey: string;
  turnCount: number;
  inputTokens: number;
  outputTokens: number;
  outcome: DreamerScopeOutcome | null;
  createdAt: string;
};

/** The messages a turn added: the brief of the first turn, then tool results. */
export type DreamerTurnInputMessage =
  | { role: "user"; content: string }
  | {
      role: "tool";
      toolCallId: string;
      name: string;
      content: string;
      isError: boolean;
    };

export type DreamerToolCall = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
};

export type DreamerTurnFailure = "model_failed" | "truncated" | "unstorable";

export type DreamerTurnOutput =
  | {
      kind: "answered";
      content: string;
      toolCalls: DreamerToolCall[];
      usage: { inputTokens: number; outputTokens: number };
    }
  | {
      kind: "failed";
      reason: DreamerTurnFailure;
      /** What the provider billed for the call, when it answered. */
      usage?: { inputTokens: number; outputTokens: number } | null;
    };

/** What the host answered a host-tool call with; `result` carries a `status`. */
export type DreamerHostResult = {
  callId: string;
  tool: "resolve_target" | "submit_proposal";
  result: Record<string, unknown>;
};

export type DreamerTrajectoryTurn = {
  id: string;
  /** A turn asked again after a restart repeats its ordinal. */
  ordinal: number;
  /** `compaction`: a summary turn. */
  purpose: "agent" | "compaction";
  input: DreamerTurnInputMessage[] | null;
  output: DreamerTurnOutput;
  hostResults: DreamerHostResult[];
  createdAt: string;
};

export type DreamerTrajectory = DreamerTrajectorySummary & {
  runId: string;
  /** In the order they were kept. */
  turns: DreamerTrajectoryTurn[];
};

/** A run's curator trajectories, one per scope, by scope key. */
export function useDreamerRunTrajectories(params: {
  runId: string;
  enabled: boolean;
  runActive: boolean;
}) {
  const query = useQuery({
    queryKey: [...dreamerKeys.trajectories, "run", params.runId],
    queryFn: async () => {
      const { data, error } = await archestraApiClient.get<{
        200: DreamerTrajectorySummary[];
      }>({ url: `/api/dreamer/runs/${params.runId}/trajectories` });
      throwOnApiError(error, { toastOnError: false });
      return data ?? [];
    },
    enabled: params.enabled,
    refetchInterval: params.runActive ? RUN_REFRESH_MS : false,
  });
  useRefetchWhenRunEnds(params.runActive, query.refetch);
  return query;
}

export function useDreamerTrajectory(params: {
  id: string;
  runActive: boolean;
}) {
  const query = useQuery({
    queryKey: [...dreamerKeys.trajectories, "detail", params.id],
    queryFn: async () => {
      const { data, error } = await archestraApiClient.get<{
        200: DreamerTrajectory;
      }>({ url: `/api/dreamer/trajectories/${params.id}` });
      throwOnApiError(error, { toastOnError: false, allowNotFound: true });
      return data ?? null;
    },
    refetchInterval: params.runActive ? RUN_REFRESH_MS : false,
  });
  useRefetchWhenRunEnds(params.runActive, query.refetch);
  return query;
}

/**
 * Polling stops once the runs list sees the run end, and its last poll may
 * predate the run's final writes (the outcomes): read once more then.
 */
function useRefetchWhenRunEnds(runActive: boolean, refetch: () => unknown) {
  const wasActive = useRef(runActive);
  useEffect(() => {
    if (wasActive.current && !runActive) refetch();
    wasActive.current = runActive;
  }, [runActive, refetch]);
}

export function useDreamerSettings() {
  return useQuery({
    queryKey: dreamerKeys.settings,
    queryFn: async () => {
      const { data, error } = await archestraApiClient.get<{
        200: DreamerSettings;
      }>({ url: "/api/dreamer/settings" });
      throwOnApiError(error, { toastOnError: false });
      return data ?? null;
    },
  });
}

export function useSaveDreamerSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: DreamerSettingsInput) => {
      const { data, error } = await archestraApiClient.put<{
        200: DreamerSettings;
      }>({
        url: "/api/dreamer/settings",
        body,
        headers: { "Content-Type": "application/json" },
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: (data) => {
      toast.success("Settings saved");
      queryClient.setQueryData(dreamerKeys.settings, data);
    },
  });
}

/**
 * The GitHub App the Curator reads private repositories with, and the only
 * repositories it reads (canonical `host/owner/repo`; null for any).
 * Organization admins only.
 */
export type DreamerRepoAccess = {
  githubAppConfigId: string | null;
  repoAllowlist: string[] | null;
};

export function useDreamerRepoAccess(enabled: boolean) {
  return useQuery({
    enabled,
    queryKey: dreamerKeys.repoAccess,
    queryFn: async () => {
      const { data, error } = await archestraApiClient.get<{
        200: DreamerRepoAccess;
      }>({ url: "/api/dreamer/settings/repo-access" });
      throwOnApiError(error, { toastOnError: false });
      return data ?? null;
    },
  });
}

export function useSaveDreamerRepoAccess() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: DreamerRepoAccess) => {
      const { data, error } = await archestraApiClient.put<{
        200: DreamerRepoAccess;
      }>({
        url: "/api/dreamer/settings/repo-access",
        body,
        headers: { "Content-Type": "application/json" },
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: (data) => {
      toast.success("Repository access saved");
      queryClient.setQueryData(dreamerKeys.repoAccess, data);
    },
  });
}

/** The organization's GitHub tokens, for the repository access. */
export function useGithubPats(enabled: boolean) {
  return useQuery({
    enabled,
    queryKey: ["github-pats"] as const,
    queryFn: async () => {
      const { data, error } = await archestraApiSdk.listGithubPats();
      throwOnApiError(error, { toastOnError: false });
      return data ?? [];
    },
  });
}

/** The organization's GitHub Apps, for the repository access. */
export function useGithubAppConfigs(enabled: boolean) {
  return useQuery({
    enabled,
    queryKey: ["github-app-configs"] as const,
    queryFn: async () => {
      const { data, error } = await archestraApiSdk.listGithubAppConfigs();
      throwOnApiError(error, { toastOnError: false });
      return data ?? [];
    },
  });
}

// === internal ===

/** How often the runs are read again while one is queued or running. */
const RUN_REFRESH_MS = 5_000;

const dreamerKeys = {
  all: ["dreamer"] as const,
  runs: ["dreamer", "runs"] as const,
  proposals: ["dreamer", "proposals"] as const,
  insights: ["dreamer", "insights"] as const,
  records: ["dreamer", "records"] as const,
  settings: ["dreamer", "settings"] as const,
  repoAccess: ["dreamer", "settings", "repo-access"] as const,
  people: ["dreamer", "people"] as const,
  trajectories: ["dreamer", "trajectories"] as const,
};

function runItemsQuery(params: {
  runId: string | undefined;
  owner: string | undefined;
}) {
  return {
    ...(params.runId && { runId: params.runId }),
    ...(params.owner && { owner: params.owner }),
  };
}
