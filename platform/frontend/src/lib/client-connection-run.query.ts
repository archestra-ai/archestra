import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import { useMutation, useQuery } from "@tanstack/react-query";
import { handleApiError, throwOnApiError, toApiError } from "@/lib/utils/api";

export type ConnectRun =
  archestraApiTypes.GetClientConnectionRunResponses["200"];

/**
 * Makes a connect run for the Connect page's click: the id that the page puts
 * in the `archestra://` link and in the program's download, so that it can
 * follow the connect the program starts.
 */
export function useStartConnectRun() {
  return useMutation({
    mutationFn: async (
      body: archestraApiTypes.StartClientConnectionRunData["body"],
    ) => {
      const { data, error } = await archestraApiSdk.startClientConnectionRun({
        body,
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
  });
}

/**
 * A connect run's state, read every 1.5 s until it ends, in the background
 * too: the person is in the approval tab meanwhile. Null: the server no
 * longer knows the run, which ends it.
 */
export function useConnectRun(id: string | null) {
  return useQuery({
    queryKey: connectRunQueryKey(id),
    enabled: Boolean(id),
    retry: false,
    refetchOnWindowFocus: true,
    refetchIntervalInBackground: true,
    refetchInterval: (query) =>
      query.state.error ||
      query.state.data === null ||
      runEnded(query.state.data)
        ? false
        : CONNECT_RUN_POLL_MS,
    queryFn: () => readConnectRun(id ?? ""),
  });
}

export function connectRunQueryKey(id: string | null) {
  return ["client-connection-run", id] as const;
}

/** One read of a run. Null: the server no longer knows it. */
export async function readConnectRun(id: string): Promise<ConnectRun | null> {
  const { data, error, response } =
    await archestraApiSdk.getClientConnectionRun({ path: { id } });
  if (response?.status === 404) return null;
  throwOnApiError(error, { toastOnError: false });
  return data ?? null;
}

/**
 * Whether nothing more comes from the server: the run failed or ended, or
 * its app is set up and the sign-in ended too. The program reports again
 * when its sign-in ends, within its five minutes; after six the page stops
 * waiting. A connect again with no approval starts no sign-in, so it ends
 * with its setup.
 */
export function runEnded(
  run: Pick<ConnectRun, "state" | "result" | "reconnect"> | undefined,
  now = Date.now(),
) {
  if (!run) return false;
  if (run.state !== "done") {
    return (
      run.state === "failed" ||
      run.state === "declined" ||
      run.state === "expired"
    );
  }
  return (
    run.result?.signIn?.state !== "needed" ||
    run.reconnect === true ||
    signInOverdue(run, now)
  );
}

/** The program's sign-in has had its time: it did not report its end. */
export function signInOverdue(
  run: Pick<ConnectRun, "result">,
  now = Date.now(),
): boolean {
  const reportedAt = run.result ? Date.parse(run.result.reportedAt) : now;
  return now - reportedAt > SIGN_IN_WAIT_MS;
}

// ===

const CONNECT_RUN_POLL_MS = 1500;
const SIGN_IN_WAIT_MS = 6 * 60_000;
