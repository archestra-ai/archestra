/**
 * The one place the backend talks to PostHog's ingestion API. Shared by the
 * instance heartbeat and the product-event client so both send the same
 * instance identity.
 */

/** Properties every backend event carries, so events group by installation. */
export function instanceEventProperties(params: {
  instanceId: string;
  appVersion: string;
}): {
  app_version: string;
  instance_id: string;
  source: "backend";
  $groups: { instance: string };
} {
  return {
    app_version: params.appVersion,
    instance_id: params.instanceId,
    source: "backend",
    $groups: { instance: params.instanceId },
  };
}

/** POST a payload to PostHog; throws when PostHog does not accept it. */
export async function postToPostHog(params: {
  host: string;
  path: "/capture/" | "/batch/";
  body: Record<string, unknown>;
  fetchFn?: typeof fetch;
}): Promise<void> {
  const response = await (params.fetchFn ?? fetch)(
    new URL(params.path, params.host).toString(),
    {
      method: "POST",
      signal: AbortSignal.timeout(POSTHOG_TIMEOUT_MS),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params.body),
    },
  );

  if (!response.ok) {
    throw new Error(
      `PostHog capture failed with status ${response.status} ${response.statusText}`,
    );
  }
}

const POSTHOG_TIMEOUT_MS = 10_000;
