import { archestraApiClient } from "@archestra/shared";
import type * as shared from "@archestra/shared/dreamer";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import type { z } from "zod";
import { throwOnApiError } from "@/lib/utils/api";

// The dreamer endpoints are not in the API reference, so the generated client
// has no functions or types for them: the types are those of their schemas,
// as the response JSON carries them.

export type DreamerRun = shared.DreamerJson<shared.DreamerRun>;
export type DreamerLabel = shared.DreamerJson<shared.DreamerLabel>;
type DreamerApply = shared.DreamerJson<shared.DreamerApply>;
export type DreamerProposal = shared.DreamerJson<shared.DreamerProposal>;
export type DreamerProposalDetail =
  shared.DreamerJson<shared.DreamerProposalDetail>;
export type DreamerInsightSummary =
  shared.DreamerJson<shared.DreamerInsightSummary>;
type DreamerInsightDetail = shared.DreamerJson<shared.DreamerInsightDetail>;
export type DreamerRecordSummary = shared.DreamerJson<
  z.infer<typeof shared.DreamerRecordSummarySchema>
>;
export type DreamerRecord = shared.DreamerJson<shared.DreamerRecord>;
export type DreamerSettings = shared.DreamerJson<shared.DreamerSettings>;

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
      throwOnApiError(error);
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
      throwOnApiError(error);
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
    mutationFn: async (
      body: z.input<typeof shared.PutDreamerLabelBodySchema>,
    ) => {
      const { data, error } = await archestraApiClient.put<{
        200: DreamerLabel;
      }>({
        url: "/api/dreamer/labels",
        body,
        headers: { "Content-Type": "application/json" },
      });
      throwOnApiError(error);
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
      throwOnApiError(error);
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

/**
 * Whether the caller is a dreamer admin, and the people the owner filter
 * offers them (names anonymized but their own).
 */
export function useDreamerPeople() {
  return useQuery({
    queryKey: dreamerKeys.people,
    queryFn: async () => {
      const { data, error } = await archestraApiClient.get<{
        200: shared.DreamerPeople;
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
    mutationFn: async (body: shared.PutDreamerSettingsBody) => {
      const { data, error } = await archestraApiClient.put<{
        200: DreamerSettings;
      }>({
        url: "/api/dreamer/settings",
        body,
        headers: { "Content-Type": "application/json" },
      });
      throwOnApiError(error);
      return data;
    },
    onSuccess: (data) => {
      toast.success("Settings saved");
      queryClient.setQueryData(dreamerKeys.settings, data);
    },
  });
}

export function useDreamerRepoAccess() {
  return useQuery({
    queryKey: dreamerKeys.repoAccess,
    queryFn: async () => {
      const { data, error } = await archestraApiClient.get<{
        200: shared.DreamerRepoAccess;
      }>({ url: "/api/dreamer/settings/repo-access" });
      throwOnApiError(error, { toastOnError: false });
      return data ?? null;
    },
  });
}

export function useSaveDreamerRepoAccess() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: shared.DreamerRepoAccess) => {
      const { data, error } = await archestraApiClient.put<{
        200: shared.DreamerRepoAccess;
      }>({
        url: "/api/dreamer/settings/repo-access",
        body,
        headers: { "Content-Type": "application/json" },
      });
      throwOnApiError(error);
      return data;
    },
    onSuccess: (data) => {
      toast.success("Repository access saved");
      queryClient.setQueryData(dreamerKeys.repoAccess, data);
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
