import { archestraApiClient } from "@archestra/shared";
import type * as shared from "@archestra/shared/nocturne";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import type { z } from "zod";
import { throwOnApiError } from "@/lib/utils/api";
import { withTokenBudget } from "./nocturne.utils";

// The nocturne endpoints are not in the API reference, so the generated client
// has no functions or types for them: the types are those of their schemas,
// as the response JSON carries them.

export type NocturneRun = shared.NocturneJson<shared.NocturneRun>;
export type NocturneLabel = shared.NocturneJson<shared.NocturneLabel>;
type NocturneApply = shared.NocturneJson<shared.NocturneApply>;
export type NocturneProposal = shared.NocturneJson<shared.NocturneProposal>;
export type NocturneProposalDetail =
  shared.NocturneJson<shared.NocturneProposalDetail>;
export type NocturneInsightSummary =
  shared.NocturneJson<shared.NocturneInsightSummary>;
type NocturneInsightDetail = shared.NocturneJson<shared.NocturneInsightDetail>;
export type NocturneRecordSummary = shared.NocturneJson<
  z.infer<typeof shared.NocturneRecordSummarySchema>
>;
export type NocturneRecord = shared.NocturneJson<shared.NocturneRecord>;
export type NocturneSettings = shared.NocturneJson<shared.NocturneSettings>;

type Paginated<T> = {
  data: T[];
  pagination: { total: number };
};

/**
 * The runs, newest first. `watchFirstRun` (the local app) also reads them
 * while there are none, since the first run starts by itself, and more often
 * while that first run goes, so its page follows it closely.
 */
export function useNocturneRuns({ watchFirstRun = false } = {}) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: nocturneKeys.runs,
    queryFn: async () => {
      const before = queryClient.getQueryData<NocturneRun[]>(nocturneKeys.runs);
      const runs =
        (await read<NocturneRun[]>({ url: "/api/nocturne/runs" })) ?? [];
      // A run publishes as it goes: the open lists follow it, to its end.
      if ([...(before ?? []), ...runs].some(isRunActive)) {
        void queryClient.invalidateQueries({
          queryKey: nocturneKeys.proposals,
        });
        void queryClient.invalidateQueries({ queryKey: nocturneKeys.insights });
      }
      return runs;
    },
    // A run takes minutes: read the list again until it ends.
    refetchInterval: (query) => {
      const runs = query.state.data;
      const active = runs?.some(isRunActive) ?? false;
      if (watchFirstRun && runs && !runs.some(isRunDone)) {
        if (active) return DISCOVERY_REFRESH_MS;
        if (runs.length === 0) return RUN_REFRESH_MS;
      }
      return active ? RUN_REFRESH_MS : false;
    },
  });
}

/**
 * What a local run has found so far, oldest first: read every two seconds
 * while it goes, and once more when it ends.
 */
export function useNocturneLocalDiscoveries(params: {
  runId: string | undefined;
  active: boolean;
}) {
  const query = useQuery({
    queryKey: [...nocturneKeys.discoveries, params.runId],
    queryFn: async () =>
      (await read<shared.NocturneLocalDiscoveries>({
        url: `/api/nocturne/runs/${params.runId}/discoveries`,
      })) ?? EMPTY_DISCOVERIES,
    enabled: !!params.runId,
    refetchInterval: params.active ? DISCOVERY_REFRESH_MS : false,
  });
  useRefetchWhenRunEnds(params.active, query.refetch);
  return query;
}

const EMPTY_DISCOVERIES: shared.NocturneLocalDiscoveries = {
  problems: [],
  insights: [],
  proposals: [],
};

export function useStartNocturneRun() {
  const queryClient = useQueryClient();
  return useMutation({
    /** A run over each person's newest `sessions` sessions. */
    mutationFn: (sessions: number) =>
      post<NocturneRun>({ url: "/api/nocturne/runs", body: { sessions } }),
    onSuccess: () => toast.success("Run started"),
    // A 409 means another member started or stopped a run meanwhile.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: nocturneKeys.runs }),
  });
}

export function useStopNocturneRun() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      post<NocturneRun>({ url: `/api/nocturne/runs/${id}/stop` }),
    onSuccess: () => toast.success("Run stopped"),
    // A 409 means another member started or stopped a run meanwhile.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: nocturneKeys.runs }),
  });
}

export function useNocturneProposals(params: {
  runId: string | undefined;
  owner: string | undefined;
  enabled: boolean;
}) {
  return useQuery({
    queryKey: [...nocturneKeys.proposals, params.runId, params.owner],
    queryFn: async () =>
      (
        (await read<NocturneProposal[]>({
          url: "/api/nocturne/proposals",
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
}: Pick<NocturneProposal, "sink" | "apply">): boolean {
  return (
    sink === "archestra_cli" &&
    apply?.sink === "archestra_cli" &&
    (apply.state === "running" || apply.state === "undoing")
  );
}

export function useNocturneProposal(id: string) {
  return useQuery({
    queryKey: [...nocturneKeys.proposals, "detail", id],
    queryFn: async () => {
      const proposal = await read<NocturneProposalDetail>({
        url: `/api/nocturne/proposals/${id}`,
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

export function useNocturneInsights(params: {
  runId: string | undefined;
  owner: string | undefined;
  enabled: boolean;
}) {
  return useQuery({
    queryKey: [...nocturneKeys.insights, params.runId, params.owner],
    queryFn: async () =>
      (await read<NocturneInsightSummary[]>({
        url: "/api/nocturne/insights",
        query: runItemsQuery(params),
      })) ?? [],
    enabled: params.enabled,
  });
}

export function useNocturneInsight(id: string) {
  return useQuery({
    queryKey: [...nocturneKeys.insights, "detail", id],
    queryFn: async () =>
      (await read<NocturneInsightDetail>({
        url: `/api/nocturne/insights/${id}`,
        allowNotFound: true,
      })) ?? null,
  });
}

/** The records the caller may read, the newest session day first. */
export function useNocturneRecords(params: {
  limit: number;
  offset: number;
  owner: string | undefined;
  /** False while the records aren't shown; on by default. */
  enabled?: boolean;
}) {
  return useQuery({
    enabled: params.enabled ?? true,
    queryKey: [
      ...nocturneKeys.records,
      params.limit,
      params.offset,
      params.owner,
    ],
    queryFn: async () =>
      (await read<Paginated<NocturneRecordSummary>>({
        url: "/api/nocturne/records",
        query: {
          limit: params.limit,
          offset: params.offset,
          ...(params.owner && { owner: params.owner }),
        },
      })) ?? { data: [], pagination: { total: 0 } },
  });
}

export function useNocturneRecord(id: string) {
  return useQuery({
    queryKey: [...nocturneKeys.records, "detail", id],
    queryFn: async () =>
      (await read<NocturneRecord>({
        url: `/api/nocturne/records/${id}`,
        allowNotFound: true,
      })) ?? null,
  });
}

/**
 * Apply a proposal with its Sink, such as opening its pull request. A
 * running or done apply comes back as it is; a failed one is tried again.
 */
export function useApplyNocturneProposal() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      post<NocturneApply>({ url: `/api/nocturne/proposals/${id}/apply` }),
    onSuccess: (apply) => {
      // The local app writes a personal change at once; the app's waits for
      // the person's computer, and only a pull request is done here.
      if (apply?.state === "done") {
        toast.success(
          apply.sink === "archestra_cli" ? "Applied" : "Pull request opened",
        );
      }
      queryClient.invalidateQueries({ queryKey: nocturneKeys.proposals });
      queryClient.invalidateQueries({ queryKey: nocturneKeys.insights });
    },
  });
}

/**
 * Undo a personal change applied on the person's computer: the tray icon
 * there undoes it, and then the proposal can be applied again.
 */
export function useUndoNocturneProposal() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      post<NocturneApply>({ url: `/api/nocturne/proposals/${id}/undo` }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: nocturneKeys.proposals });
    },
  });
}

/**
 * Mark an insight or proposal Good or Bad for everyone, with feedback when
 * there is any. Its form says when it is saved, so a success has no toast.
 */
export function useSetNocturneLabel() {
  const queryClient = useQueryClient();
  return useMutation({
    // One at a time: the last label set stands, so they go in order.
    scope: { id: "nocturne-label" },
    mutationFn: (body: z.input<typeof shared.PutNocturneLabelBodySchema>) =>
      put<NocturneLabel>("/api/nocturne/labels", body),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: nocturneKeys.insights });
      queryClient.invalidateQueries({ queryKey: nocturneKeys.proposals });
    },
  });
}

/** Delete one of the caller's own records; its session is not stored again. */
export function useDeleteNocturneRecord() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const { error } = await archestraApiClient.delete<{
        200: { success: boolean };
      }>({ url: `/api/nocturne/records/${id}` });
      throwOnApiError(error);
    },
    onSuccess: (_data, id) => {
      toast.success("Record deleted");
      // Its own page is being left: asking for it again would only get a 404.
      const detail = [...nocturneKeys.records, "detail", id];
      // Its tasks and problems leave every insight and proposal.
      queryClient.invalidateQueries({
        queryKey: nocturneKeys.all,
        predicate: (query) =>
          JSON.stringify(query.queryKey) !== JSON.stringify(detail),
      });
    },
  });
}

/** Delete all runs' data and, on demand, the mined records, for everyone. */
export function useCleanNocturneData() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: shared.CleanNocturneDataBody) =>
      post<{ success: boolean }>({ url: "/api/nocturne/clean", body }),
    onSuccess: () => toast.success("Data deleted"),
    // A 409 means someone started a run meanwhile.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: nocturneKeys.all }),
  });
}

export function isRunActive(run: NocturneRun): boolean {
  return run.status === "queued" || run.status === "running";
}

function isRunDone(run: NocturneRun): boolean {
  return run.status === "done";
}

/**
 * Whether the caller is a nocturne admin, and the people the owner filter
 * offers them (names anonymized but their own).
 */
export function useNocturnePeople() {
  return useQuery({
    queryKey: nocturneKeys.people,
    queryFn: async () =>
      (await read<shared.NocturnePeople>({ url: "/api/nocturne/people" })) ?? {
        userId: "",
        admin: false,
        people: [],
      },
  });
}

/** How a curator scope's agent ended. */
export type NocturneScopeOutcome =
  shared.NocturneJson<shared.NocturneCuratorScopeOutcome>;
/** A curator scope's trajectory as a run lists it. Nocturne admins only. */
export type NocturneTrajectorySummary =
  shared.NocturneJson<shared.NocturneTrajectorySummary>;
export type NocturneTrajectory = shared.NocturneJson<shared.NocturneTrajectory>;
export type NocturneTrajectoryTurn = NocturneTrajectory["turns"][number];
/** The messages a turn added: the brief of the first turn, then tool results. */
export type NocturneTurnInputMessage = NonNullable<
  NocturneTrajectoryTurn["input"]
>[number];
export type NocturneToolCall = Extract<
  NocturneTrajectoryTurn["output"],
  { kind: "answered" }
>["toolCalls"][number];
export type NocturneTurnFailure = shared.NocturneCuratorCompactionFailure;
/** What the host answered a host-tool call with; `result` carries a `status`. */
export type NocturneHostResult = NocturneTrajectoryTurn["hostResults"][number];

/** A run's curator trajectories, one per scope, by scope key. */
export function useNocturneRunTrajectories(params: {
  runId: string;
  enabled: boolean;
  runActive: boolean;
}) {
  const query = useQuery({
    queryKey: [...nocturneKeys.trajectories, "run", params.runId],
    queryFn: async () =>
      (await read<NocturneTrajectorySummary[]>({
        url: `/api/nocturne/runs/${params.runId}/trajectories`,
      })) ?? [],
    enabled: params.enabled,
    refetchInterval: params.runActive ? RUN_REFRESH_MS : false,
  });
  useRefetchWhenRunEnds(params.runActive, query.refetch);
  return query;
}

export function useNocturneTrajectory(params: {
  id: string;
  runActive: boolean;
}) {
  const query = useQuery({
    queryKey: [...nocturneKeys.trajectories, "detail", params.id],
    queryFn: async () =>
      (await read<NocturneTrajectory>({
        url: `/api/nocturne/trajectories/${params.id}`,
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

export function useNocturneSettings() {
  return useQuery({
    queryKey: nocturneKeys.settings,
    queryFn: async () =>
      (await read<NocturneSettings>({ url: "/api/nocturne/settings" })) ?? null,
  });
}

/**
 * Saves the parts of the settings page that are given. Each is cached once
 * stored, so when the second fails only that one is left to save.
 */
export function useSaveNocturneSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      settings,
      repoAccess,
    }: {
      settings?: shared.PutNocturneSettingsBody;
      repoAccess?: shared.NocturneRepoAccess;
    }) => {
      if (settings) {
        queryClient.setQueryData(
          nocturneKeys.settings,
          await put<NocturneSettings>("/api/nocturne/settings", settings),
        );
      }
      if (repoAccess) {
        queryClient.setQueryData(
          nocturneKeys.repoAccess,
          await put<shared.NocturneRepoAccess>(
            "/api/nocturne/settings/repo-access",
            repoAccess,
          ),
        );
      }
    },
    onSuccess: () => toast.success("Settings saved"),
  });
}

/** The local app's settings (`src/local`): models by id, and one model key. */
export function useNocturneLocalSettings() {
  return useQuery({
    queryKey: nocturneKeys.localSettings,
    queryFn: async () =>
      (await read<shared.NocturneLocalSettings>({
        url: "/api/nocturne/settings",
      })) ?? null,
  });
}

/**
 * The models the local app's steps can run on: OpenRouter's list, or with a
 * subscription the few names its program takes; read once a model select
 * opens.
 */
export function useNocturneLocalModels({ enabled }: { enabled: boolean }) {
  return useQuery({
    enabled,
    queryKey: nocturneKeys.localModels,
    queryFn: async () =>
      (await read<shared.NocturneLocalModel[]>({
        url: "/api/nocturne/models",
      })) ?? [],
    staleTime: 60 * 60 * 1000,
  });
}

export function useSaveNocturneLocalSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: shared.PutNocturneLocalSettingsBody) =>
      put<shared.NocturneLocalSettings>("/api/nocturne/settings", body),
    onSuccess: (data) => {
      toast.success("Settings saved");
      queryClient.setQueryData(nocturneKeys.localSettings, data);
    },
  });
}

export function useNocturneRepoAccess({ enabled }: { enabled: boolean }) {
  return useQuery({
    enabled,
    queryKey: nocturneKeys.repoAccess,
    queryFn: async () =>
      (await read<shared.NocturneRepoAccess>({
        url: "/api/nocturne/settings/repo-access",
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

/** How often the local app's first run, and what it found, are read again. */
const DISCOVERY_REFRESH_MS = 2_000;

const nocturneKeys = {
  all: ["nocturne"] as const,
  runs: ["nocturne", "runs"] as const,
  proposals: ["nocturne", "proposals"] as const,
  insights: ["nocturne", "insights"] as const,
  records: ["nocturne", "records"] as const,
  settings: ["nocturne", "settings"] as const,
  localSettings: ["nocturne", "local-settings"] as const,
  localModels: ["nocturne", "local-models"] as const,
  repoAccess: ["nocturne", "settings", "repo-access"] as const,
  people: ["nocturne", "people"] as const,
  trajectories: ["nocturne", "trajectories"] as const,
  discoveries: ["nocturne", "discoveries"] as const,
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
