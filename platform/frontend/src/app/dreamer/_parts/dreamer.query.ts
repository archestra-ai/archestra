import { archestraApiClient } from "@archestra/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
};

export type DreamerChangeKind = "rule" | "skill_edit" | "new_skill" | "setup";
export type DreamerScope = "personal" | "team";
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
  /** The sessions its entries come from. */
  sessionsN: number;
  /** The sessions the run that last changed it went through; null when that run made no proposal. */
  sessionsM: number | null;
  /** The proposals made from it. */
  proposalCount: number;
  /** The people its entries come from: all of them, not only those the viewer may see. */
  peopleCount: number;
};

type DreamerInsightDetail = DreamerInsightSummary & {
  entries: DreamerEntry[];
  proposals: DreamerProposal[];
};

export type DreamerLesson = {
  id: string;
  runId: string;
  text: string;
  changeKind: DreamerChangeKind | "none";
  skill: string | null;
  scope: DreamerScope;
  whyNone: string | null;
  entries: DreamerEntry[];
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
  sessionsN: number;
  sessionsM: number;
  /** The people its entries come from, through its lessons and their insights: all of them. */
  peopleCount: number;
  lessonIds: string[];
  label: DreamerLabel | null;
};

export type DreamerProposalDetail = DreamerProposal & {
  insights: (DreamerInsight & { lessons: DreamerLesson[] })[];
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
    mutationFn: async () => {
      const { data, error } = await archestraApiClient.post<{
        200: DreamerRun;
      }>({ url: "/api/dreamer/runs" });
      if (error) {
        // A run already in progress (409) is told in the same toast.
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: () => {
      toast.success("Run started");
      queryClient.invalidateQueries({ queryKey: dreamerKeys.runs });
    },
  });
}

export function useDreamerProposals(params: {
  runId: string | undefined;
  enabled: boolean;
}) {
  return useQuery({
    queryKey: [...dreamerKeys.proposals, params.runId],
    queryFn: async () => {
      const { data, error } = await archestraApiClient.get<{
        200: DreamerProposal[];
      }>({ url: "/api/dreamer/proposals", query: runItemsQuery(params) });
      throwOnApiError(error, { toastOnError: false });
      return data ?? [];
    },
    enabled: params.enabled,
  });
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
  });
}

export function useDreamerInsights(params: {
  runId: string | undefined;
  enabled: boolean;
}) {
  return useQuery({
    queryKey: [...dreamerKeys.insights, params.runId],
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

/** The caller's own records, the newest session day first. */
export function useDreamerRecords(params: { limit: number; offset: number }) {
  return useQuery({
    queryKey: [...dreamerKeys.records, params.limit, params.offset],
    queryFn: async () => {
      const { data, error } = await archestraApiClient.get<{
        200: Paginated<DreamerRecordSummary>;
      }>({
        url: "/api/dreamer/records",
        query: { limit: params.limit, offset: params.offset },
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

// === internal ===

/** How often the runs are read again while one is queued or running. */
const RUN_REFRESH_MS = 5_000;

const dreamerKeys = {
  all: ["dreamer"] as const,
  runs: ["dreamer", "runs"] as const,
  proposals: ["dreamer", "proposals"] as const,
  insights: ["dreamer", "insights"] as const,
  records: ["dreamer", "records"] as const,
};

function runItemsQuery(params: { runId: string | undefined }) {
  return {
    ...(params.runId && { runId: params.runId }),
  };
}
