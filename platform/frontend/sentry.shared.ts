import type { BrowserOptions, EdgeOptions, NodeOptions } from "@sentry/nextjs";

const FRONTEND_BROWSER_TRACES_SAMPLE_RATE = 0.05;
const FRONTEND_SERVER_TRACES_SAMPLE_RATE = 0.02;

/**
 * Environments that mean "someone's laptop". A developer who has the DSN in
 * their local env file otherwise reports into the same project as the
 * deployments, and those events are indistinguishable from real ones at a
 * glance while carrying local absolute paths and a dev-server build's frames.
 */
const LOCAL_ENVIRONMENTS = new Set(["development", "test", "local"]);

/**
 * Whether frontend telemetry should start at all. Every entry point (browser,
 * server, edge) goes through this so they cannot drift apart.
 *
 * To exercise reporting from a local build, set the environment override
 * (NEXT_PUBLIC_ARCHESTRA_SENTRY_ENVIRONMENT) to something outside this set.
 */
export function shouldEnableFrontendTelemetry(params: {
  dsn: string | undefined;
  environment: string | undefined;
}): boolean {
  if (!params.dsn) return false;
  return !LOCAL_ENVIRONMENTS.has(params.environment?.toLowerCase() ?? "");
}

export function getFrontendBrowserSentryOptions(
  params: Pick<BrowserOptions, "dsn" | "environment">,
): BrowserOptions {
  return {
    dsn: params.dsn,
    environment: params.environment,
    tracesSampleRate: FRONTEND_BROWSER_TRACES_SAMPLE_RATE,
    enableLogs: true,
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    sendDefaultPii: false,
    beforeSend: (event) => (isBrowserNetworkFailure(event) ? null : event),
  };
}

/**
 * What each browser says when a `fetch` never got a response: Chrome,
 * Firefox, then Safari. The SDK may append the host, as in
 * "Failed to fetch (localhost:3000)". "Failed to fetch dynamically imported
 * module" is a missing page file, not a lost connection, and stays reported.
 */
const NETWORK_FAILURE_MESSAGE =
  /^(Failed to fetch|NetworkError when attempting to fetch resource\.|Load failed|The network connection was lost\.)( \([^)]*\))?$/;

/**
 * A request that never reached the backend: the server was restarting, the
 * laptop slept, the user went offline or closed the tab mid-request. The
 * browser reports these as a `TypeError`, and every API call that hit one
 * (the API error toast, an error boundary, an unhandled rejection) filed it as
 * an application error. The user still sees the failure; there is no defect
 * on our side to triage.
 */
export function isBrowserNetworkFailure(event: object): boolean {
  const exceptions = (
    event as { exception?: { values?: { type?: string; value?: string }[] } }
  ).exception?.values;
  if (!exceptions?.length) return false;
  return exceptions.every(
    (exception) =>
      exception.type === "TypeError" &&
      NETWORK_FAILURE_MESSAGE.test(exception.value ?? ""),
  );
}

export function getFrontendServerSentryOptions(
  params: Pick<NodeOptions, "dsn" | "environment">,
): NodeOptions {
  return {
    dsn: params.dsn,
    environment: params.environment,
    tracesSampleRate: FRONTEND_SERVER_TRACES_SAMPLE_RATE,
    enableLogs: true,
    sendDefaultPii: false,
  };
}

export function getFrontendEdgeSentryOptions(
  params: Pick<EdgeOptions, "dsn" | "environment">,
): EdgeOptions {
  return {
    dsn: params.dsn,
    environment: params.environment,
    tracesSampleRate: FRONTEND_SERVER_TRACES_SAMPLE_RATE,
    enableLogs: true,
    sendDefaultPii: false,
  };
}
