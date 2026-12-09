import type { QueryClient } from "@tanstack/react-query";
import { awaitBootstrapSeed } from "@/lib/auth/auth.query";
import { organizationKeys } from "@/lib/organization.query";

/**
 * Reads the organization and the available provider keys again after the
 * first key is added, before the page decides on the default model step.
 *
 * The cached copies predate the key, and adding a key can set the
 * organization default on the server (a first OpenRouter key does). While the
 * page's bootstrap request is in flight, the organization query answers with
 * the bootstrap copy, so it waits for that request to settle first: the read
 * then goes to the server. Never rejects: a failed read keeps the cached data,
 * and the step decides on that.
 */
export async function rereadAfterFirstKey(
  queryClient: QueryClient,
): Promise<void> {
  await awaitBootstrapSeed(queryClient);
  await Promise.all([
    queryClient.refetchQueries({ queryKey: organizationKeys.details() }),
    queryClient.refetchQueries({
      queryKey: ["available-llm-provider-api-keys"],
    }),
  ]);
}
