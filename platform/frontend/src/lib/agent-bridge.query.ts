import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { handleApiError, throwOnApiError, toApiError } from "@/lib/utils/api";

const hostsQueryKey = ["agent-bridge", "hosts"] as const;
const runsQueryKey = ["agent-bridge", "runs"] as const;

export type AgentBridgeRun =
  archestraApiTypes.GetAgentBridgeRunsResponses["200"][number];
export type AgentBridgeRunEvent =
  archestraApiTypes.GetAgentBridgeRunResponses["200"]["events"][number];

const ENDED: AgentBridgeRun["status"][] = ["exited", "failed", "stopped"];

export function isAgentBridgeRunEnded(run: Pick<AgentBridgeRun, "status">) {
  return ENDED.includes(run.status);
}

/** The signed-in user's connected computers, read again every 3 seconds. */
export function useAgentBridgeHosts() {
  return useQuery({
    queryKey: hostsQueryKey,
    refetchInterval: 3000,
    queryFn: async () => {
      const { data, error } = await archestraApiSdk.getAgentBridgeHosts();
      throwOnApiError(error, { toastOnError: false });
      return data ?? [];
    },
  });
}

/** The signed-in user's runs, newest first, read again every 3 seconds. */
export function useAgentBridgeRuns() {
  return useQuery({
    queryKey: runsQueryKey,
    refetchInterval: 3000,
    queryFn: async () => {
      const { data, error } = await archestraApiSdk.getAgentBridgeRuns();
      throwOnApiError(error, { toastOnError: false });
      return [...(data ?? [])].sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt),
      );
    },
  });
}

/** One run with all its events, read every second until the run ends. */
export function useAgentBridgeRun(runId: string | null) {
  return useQuery({
    queryKey: [...runsQueryKey, runId],
    enabled: Boolean(runId),
    refetchInterval: (query) =>
      query.state.data && isAgentBridgeRunEnded(query.state.data)
        ? false
        : 1000,
    queryFn: async () => {
      if (!runId) return null;
      const { data, error } = await archestraApiSdk.getAgentBridgeRun({
        path: { id: runId },
      });
      throwOnApiError(error, { toastOnError: false });
      return data ?? null;
    },
  });
}

export function useCreateAgentBridgeHostToken() {
  return useMutation({
    mutationFn: async (name: string) => {
      const { data, error } = await archestraApiSdk.createAgentBridgeHostToken({
        body: { name },
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
  });
}

export function useStartAgentBridgeRun() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      body: archestraApiTypes.CreateAgentBridgeRunData["body"],
    ) => {
      const { data, error } = await archestraApiSdk.createAgentBridgeRun({
        body,
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    // A refused launch also leaves a run behind, with the reason.
    onSettled: () => queryClient.invalidateQueries({ queryKey: runsQueryKey }),
  });
}

export function useSendAgentBridgeRunInput() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: { runId: string; text: string }) => {
      const { error } = await archestraApiSdk.sendAgentBridgeRunInput({
        path: { id: params.runId },
        body: { text: params.text },
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: runsQueryKey }),
  });
}

export function useStopAgentBridgeRun() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (runId: string) => {
      const { error } = await archestraApiSdk.stopAgentBridgeRun({
        path: { id: runId },
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: runsQueryKey }),
  });
}
