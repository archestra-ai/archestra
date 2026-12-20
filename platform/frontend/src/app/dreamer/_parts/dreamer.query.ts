import { archestraApiClient } from "@archestra/shared";
import type * as shared from "@archestra/shared/dreamer";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import type { z } from "zod";
import { throwOnApiError } from "@/lib/utils/api";
import { withTokenBudget } from "./dreamer.utils";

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
    queryFn: async () =>
      (await read<DreamerRun[]>({ url: "/api/dreamer/runs" })) ?? [],
    // A run takes minutes: read the list again until it ends.
    refetchInterval: (query) =>
      query.state.data?.some(isRunActive) ? RUN_REFRESH_MS : false,
  });
}

export function useStartDreamerRun() {
  const queryClient = useQueryClient();
  return useMutation({
    /** A run over each person's newest `sessions` sessions. */
    mutationFn: (sessions: number) =>
      post<DreamerRun>({ url: "/api/dreamer/runs", body: { sessions } }),
    onSuccess: () => toast.success("Run started"),
    // A 409 means another member started or stopped a run meanwhile.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: dreamerKeys.runs }),
  });
}

export function useStopDreamerRun() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      post<DreamerRun>({ url: `/api/dreamer/runs/${id}/stop` }),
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
    queryFn: async () =>
      (
        (await read<DreamerProposal[]>({
          url: "/api/dreamer/proposals",
          query: runItemsQuery(params),
        })) ?? []
      ).map(withTokenBudget),
    enabled: params.enabled,
    refetchInterval: (query) =>
      query.state.data?.some(waitsForComputer) ? WAIT_CHECK_MS : false,
  });
}

/** An apply or undo on the computer ends whenever its tray icon is done: poll until then. */
const WAIT_CHECK_MS = 2_000;

/**
 * Whether the proposal's apply or undo waits for the person's computer. Once
 * its Sink is gone (superseded or labeled bad), the program's report of it is
 * refused: it waits for nothing.
 */
export function waitsForComputer({
  sink,
  apply,
}: Pick<DreamerProposal, "sink" | "apply">): boolean {
  return (
    sink === "archestra_cli" &&
    apply?.sink === "archestra_cli" &&
    (apply.state === "running" || apply.state === "undoing")
  );
}

export function useDreamerProposal(id: string) {
  return useQuery({
    queryKey: [...dreamerKeys.proposals, "detail", id],
    queryFn: async () => {
      const proposal = await read<DreamerProposalDetail>({
        url: `/api/dreamer/proposals/${id}`,
        allowNotFound: true,
      });
      return proposal ? withTokenBudget(proposal) : null;
    },
    refetchInterval: (query) =>
      query.state.data && waitsForComputer(query.state.data)
        ? WAIT_CHECK_MS
        : false,
  });
}

export function useDreamerInsights(params: {
  runId: string | undefined;
  owner: string | undefined;
  enabled: boolean;
}) {
  return useQuery({
    queryKey: [...dreamerKeys.insights, params.runId, params.owner],
    queryFn: async () =>
      (await read<DreamerInsightSummary[]>({
        url: "/api/dreamer/insights",
        query: runItemsQuery(params),
      })) ?? [],
    enabled: params.enabled,
  });
}

export function useDreamerInsight(id: string) {
  return useQuery({
    queryKey: [...dreamerKeys.insights, "detail", id],
    queryFn: async () =>
      (await read<DreamerInsightDetail>({
        url: `/api/dreamer/insights/${id}`,
        allowNotFound: true,
      })) ?? null,
  });
}

/** The records the caller may read, the newest session day first. */
export function useDreamerRecords(params: {
  limit: number;
  offset: number;
  owner: string | undefined;
  /** False while the records aren't shown; on by default. */
  enabled?: boolean;
}) {
  return useQuery({
    enabled: params.enabled ?? true,
    queryKey: [
      ...dreamerKeys.records,
      params.limit,
      params.offset,
      params.owner,
    ],
    queryFn: async () =>
      (await read<Paginated<DreamerRecordSummary>>({
        url: "/api/dreamer/records",
        query: {
          limit: params.limit,
          offset: params.offset,
          ...(params.owner && { owner: params.owner }),
        },
      })) ?? { data: [], pagination: { total: 0 } },
  });
}

export function useDreamerRecord(id: string) {
  return useQuery({
    queryKey: [...dreamerKeys.records, "detail", id],
    queryFn: async () =>
      (await read<DreamerRecord>({
        url: `/api/dreamer/records/${id}`,
        allowNotFound: true,
      })) ?? null,
  });
}

/**
 * Apply a proposal with its Sink, such as opening its pull request. A
 * running or done apply comes back as it is; a failed one is tried again.
 */
export function useApplyDreamerProposal() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      post<DreamerApply>({ url: `/api/dreamer/proposals/${id}/apply` }),
    onSuccess: (apply) => {
      // The local app writes a personal change at once; the app's waits for
      // the person's computer, and only a pull request is done here.
      if (apply?.state === "done") {
        toast.success(
          apply.sink === "archestra_cli" ? "Applied" : "Pull request opened",
        );
      }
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
    mutationFn: (id: string) =>
      post<DreamerApply>({ url: `/api/dreamer/proposals/${id}/undo` }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: dreamerKeys.proposals });
    },
  });
}

/**
 * Mark an insight or proposal Good or Bad for everyone, with feedback when
 * there is any. Its form says when it is saved, so a success has no toast.
 */
export function useSetDreamerLabel() {
  const queryClient = useQueryClient();
  return useMutation({
    // One at a time: the last label set stands, so they go in order.
    scope: { id: "dreamer-label" },
    mutationFn: (body: z.input<typeof shared.PutDreamerLabelBodySchema>) =>
      put<DreamerLabel>("/api/dreamer/labels", body),
    onSuccess: () => {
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
    onSuccess: (_data, id) => {
      toast.success("Record deleted");
      // Its own page is being left: asking for it again would only get a 404.
      const detail = [...dreamerKeys.records, "detail", id];
      // Its tasks and problems leave every insight and proposal.
      queryClient.invalidateQueries({
        queryKey: dreamerKeys.all,
        predicate: (query) =>
          JSON.stringify(query.queryKey) !== JSON.stringify(detail),
      });
    },
  });
}

/** Delete all runs' data and, on demand, the mined records, for everyone. */
export function useCleanDreamerData() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: shared.CleanDreamerDataBody) =>
      post<{ success: boolean }>({ url: "/api/dreamer/clean", body }),
    onSuccess: () => toast.success("Data deleted"),
    // A 409 means someone started a run meanwhile.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: dreamerKeys.all }),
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
    queryFn: async () =>
      (await read<shared.DreamerPeople>({ url: "/api/dreamer/people" })) ?? {
        userId: "",
        admin: false,
        people: [],
      },
  });
}

/** How a curator scope's agent ended. */
export type DreamerScopeOutcome =
  shared.DreamerJson<shared.DreamerCuratorScopeOutcome>;
/** A curator scope's trajectory as a run lists it. Dreamer admins only. */
export type DreamerTrajectorySummary =
  shared.DreamerJson<shared.DreamerTrajectorySummary>;
export type DreamerTrajectory = shared.DreamerJson<shared.DreamerTrajectory>;
export type DreamerTrajectoryTurn = DreamerTrajectory["turns"][number];
/** The messages a turn added: the brief of the first turn, then tool results. */
export type DreamerTurnInputMessage = NonNullable<
  DreamerTrajectoryTurn["input"]
>[number];
export type DreamerToolCall = Extract<
  DreamerTrajectoryTurn["output"],
  { kind: "answered" }
>["toolCalls"][number];
export type DreamerTurnFailure = shared.DreamerCuratorCompactionFailure;
/** What the host answered a host-tool call with; `result` carries a `status`. */
export type DreamerHostResult = DreamerTrajectoryTurn["hostResults"][number];

/** A run's curator trajectories, one per scope, by scope key. */
export function useDreamerRunTrajectories(params: {
  runId: string;
  enabled: boolean;
  runActive: boolean;
}) {
  const query = useQuery({
    queryKey: [...dreamerKeys.trajectories, "run", params.runId],
    queryFn: async () =>
      (await read<DreamerTrajectorySummary[]>({
        url: `/api/dreamer/runs/${params.runId}/trajectories`,
      })) ?? [],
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
    queryFn: async () =>
      (await read<DreamerTrajectory>({
        url: `/api/dreamer/trajectories/${params.id}`,
        allowNotFound: true,
      })) ?? null,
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
    queryFn: async () =>
      (await read<DreamerSettings>({ url: "/api/dreamer/settings" })) ?? null,
  });
}

/**
 * Saves the parts of the settings page that are given. Each is cached once
 * stored, so when the second fails only that one is left to save.
 */
export function useSaveDreamerSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      settings,
      repoAccess,
    }: {
      settings?: shared.PutDreamerSettingsBody;
      repoAccess?: shared.DreamerRepoAccess;
    }) => {
      if (settings) {
        queryClient.setQueryData(
          dreamerKeys.settings,
          await put<DreamerSettings>("/api/dreamer/settings", settings),
        );
      }
      if (repoAccess) {
        queryClient.setQueryData(
          dreamerKeys.repoAccess,
          await put<shared.DreamerRepoAccess>(
            "/api/dreamer/settings/repo-access",
            repoAccess,
          ),
        );
      }
    },
    onSuccess: () => toast.success("Settings saved"),
  });
}

/** The local app's settings (`src/local`): models by id, and one model key. */
export function useDreamerLocalSettings() {
  return useQuery({
    queryKey: dreamerKeys.localSettings,
    queryFn: async () =>
      (await read<shared.DreamerLocalSettings>({
        url: "/api/dreamer/settings",
      })) ?? null,
  });
}

/**
 * The models the local app's steps can run on: OpenRouter's list, read once
 * a model select opens.
 */
export function useDreamerLocalModels({ enabled }: { enabled: boolean }) {
  return useQuery({
    enabled,
    queryKey: dreamerKeys.localModels,
    queryFn: async () =>
      (await read<shared.DreamerLocalModel[]>({
        url: "/api/dreamer/models",
      })) ?? [],
    staleTime: 60 * 60 * 1000,
  });
}

export function useSaveDreamerLocalSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: shared.PutDreamerLocalSettingsBody) =>
      put<shared.DreamerLocalSettings>("/api/dreamer/settings", body),
    onSuccess: (data) => {
      toast.success("Settings saved");
      queryClient.setQueryData(dreamerKeys.localSettings, data);
    },
  });
}

export function useDreamerRepoAccess({ enabled }: { enabled: boolean }) {
  return useQuery({
    enabled,
    queryKey: dreamerKeys.repoAccess,
    queryFn: async () =>
      (await read<shared.DreamerRepoAccess>({
        url: "/api/dreamer/settings/repo-access",
      })) ?? null,
  });
}

// === internal ===

// Each screen renders its own load error, so a read does not toast.
async function read<T>({
  allowNotFound,
  ...options
}: {
  url: string;
  query?: Record<string, unknown>;
  allowNotFound?: boolean;
}): Promise<T | undefined> {
  const { data, error } = await archestraApiClient.get<{ 200: T }>(options);
  throwOnApiError(error, { toastOnError: false, allowNotFound });
  return data;
}

async function post<T>(options: {
  url: string;
  body?: Record<string, unknown>;
}): Promise<T | undefined> {
  const { data, error } = await archestraApiClient.post<{ 200: T }>(options);
  throwOnApiError(error);
  return data;
}

async function put<T>(url: string, body: object): Promise<T | undefined> {
  const { data, error } = await archestraApiClient.put<{ 200: T }>({
    url,
    body,
    headers: { "Content-Type": "application/json" },
  });
  throwOnApiError(error);
  return data;
}

/** How often the runs are read again while one is queued or running. */
const RUN_REFRESH_MS = 5_000;

const dreamerKeys = {
  all: ["dreamer"] as const,
  runs: ["dreamer", "runs"] as const,
  proposals: ["dreamer", "proposals"] as const,
  insights: ["dreamer", "insights"] as const,
  records: ["dreamer", "records"] as const,
  settings: ["dreamer", "settings"] as const,
  localSettings: ["dreamer", "local-settings"] as const,
  localModels: ["dreamer", "local-models"] as const,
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
