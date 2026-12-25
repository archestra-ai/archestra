import {
  ERROR_REPORTING_DATA_COLLECTION,
  resolveErrorReporting,
  scrubErrorReportBreadcrumb,
  scrubErrorReportEvent,
} from "@archestra/shared/error-reporting";
import type { BrowserOptions } from "@sentry/react";

const FRONTEND_BROWSER_TRACES_SAMPLE_RATE = 0.05;

/**
 * Archestra's Sentry project for frontend errors. A DSN only allows sending
 * events to the project, so it is public by design; it ships in the browser
 * bundle either way.
 */
const DEFAULT_FRONTEND_DSN =
  "https://5ff9bac572fb23e3620c066cbc93ce34@o4509825927479296.ingest.de.sentry.io/4510381678461008";

/**
 * Environments that mean "someone's laptop". A developer reporting from one
 * otherwise lands in the same project as the deployments, and those events
 * are indistinguishable from real ones at a glance while carrying local
 * absolute paths and a dev-server build's frames.
 */
const LOCAL_ENVIRONMENTS = new Set(["development", "test", "local"]);

export type FrontendErrorReporting = {
  enabled: boolean;
  dsn: string;
  environment: string | undefined;
  /** Archestra's default project: errors only, no traces or logs. */
  errorsOnly: boolean;
};

/**
 * Where frontend errors go.
 *
 * Without ARCHESTRA_SENTRY_FRONTEND_DSN, errors go to Archestra's
 * project while analytics is on (off by default with an enterprise license).
 * An explicit DSN reports to that project,
 * independent of ARCHESTRA_ANALYTICS. Local environments never report; to
 * exercise reporting from a local build, set ARCHESTRA_SENTRY_ENVIRONMENT to
 * something outside that set.
 */
export function resolveFrontendErrorReporting(params: {
  dsnOverride: string | undefined;
  environmentOverride: string | undefined;
  nodeEnv: string | undefined;
  analyticsEnabled: boolean;
}): FrontendErrorReporting {
  const resolved = resolveErrorReporting({
    ...params,
    defaultDsn: DEFAULT_FRONTEND_DSN,
  });
  return {
    ...resolved,
    enabled:
      resolved.enabled && !LOCAL_ENVIRONMENTS.has(resolved.environment ?? ""),
  };
}

export function getFrontendBrowserSentryOptions(
  reporting: FrontendErrorReporting,
): BrowserOptions {
  return {
    ...getBaseOptions(reporting),
    ...(!reporting.errorsOnly && {
      tracesSampleRate: FRONTEND_BROWSER_TRACES_SAMPLE_RATE,
      enableLogs: true,
    }),
    // Session replay is PostHog's job; Sentry never records sessions.
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
  };
}

// === Internal helpers

function getBaseOptions(reporting: FrontendErrorReporting) {
  return {
    dsn: reporting.dsn,
    environment: reporting.environment,
    release: import.meta.env.VITE_SENTRY_RELEASE || undefined,
    dataCollection: ERROR_REPORTING_DATA_COLLECTION,
    // Errors only: no trace headers on outgoing requests.
    ...(reporting.errorsOnly && { tracePropagationTargets: [] }),
    beforeSend: <T extends object>(event: T) =>
      isBrowserNetworkFailure(event) ? null : scrubErrorReportEvent(event),
    beforeSendTransaction: scrubErrorReportEvent,
    beforeBreadcrumb: scrubErrorReportBreadcrumb,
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
  return (
    exceptions.some((exception) => exception.type === "TypeError") &&
    exceptions.every(
      (exception) =>
        (exception.type === "TypeError" ||
          exception.type === "ReportedApiError") &&
        NETWORK_FAILURE_MESSAGE.test(exception.value ?? ""),
    )
  );
}
