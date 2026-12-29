import { assertOrchestratorSupportsServer } from "@/docker/settings-check";
import {
  assertCanAssignEnvironment,
  assertRemoteServerUrlAllowedByNetworkPolicy,
} from "@/services/environments/environment";
import { ApiError, type InternalMcpCatalogServerType } from "@/types";

/** Server types that can be shared with further environments. */
const SHAREABLE_SERVER_TYPES: InternalMcpCatalogServerType[] = [
  "local",
  "remote",
];

/**
 * Gate the set of additional environments an MCP server is shared with, for
 * the catalog create route, the update service and their built-in tools.
 *
 * Sharing lets agents, MCP gateways and apps in those environments use the
 * server's tools. The server itself stays where it is: its deployment,
 * installs, configuration rules and trusted registries remain its home
 * environment's. So the checks here are the ones a target environment can
 * still make of a server it does not host:
 * - only a self-hosted or remote root server can be shared;
 * - the home environment is not a share target (it is always included);
 * - adding an environment takes the same grant as putting a server into it;
 * - a remote server's URL must pass every shared environment's network
 *   policy, since calls from there are held to it (see the MCP client).
 *
 * `previous` is the stored set (empty on create). Environments already in it
 * need no grant to stay, so someone who may edit a server shared by a
 * colleague is not forced to drop it. Their network policy is re-checked only
 * when `urlChanged`, as it is for the home environment.
 */
export async function assertSharedEnvironmentsAcceptable(params: {
  organizationId: string;
  userId: string;
  homeEnvironmentId: string | null;
  next: string[];
  previous: string[];
  server: {
    serverType: InternalMcpCatalogServerType;
    serverUrl: string | null;
    /** True for a hidden per-environment variant of another server. */
    isVariant: boolean;
  };
  urlChanged: boolean;
}): Promise<void> {
  const next = [...new Set(params.next)];
  if (next.length === 0) return;

  if (
    params.server.isVariant ||
    !SHAREABLE_SERVER_TYPES.includes(params.server.serverType)
  ) {
    throw new ApiError(
      400,
      "Only self-hosted and remote MCP servers can be shared with other environments.",
    );
  }
  if (params.homeEnvironmentId && next.includes(params.homeEnvironmentId)) {
    throw new ApiError(
      400,
      "An MCP server is always available in its own environment. Leave that environment out of the ones it is shared with.",
    );
  }

  const previous = new Set(params.previous);
  for (const environmentId of next) {
    const added = !previous.has(environmentId);
    if (added) {
      await assertCanAssignEnvironment({
        environmentId,
        organizationId: params.organizationId,
        userId: params.userId,
        resource: "mcpRegistry",
      });
      await assertOrchestratorSupportsServer({
        // Its own settings were checked with the server itself.
        next: {
          serverType: params.server.serverType,
          localConfig: null,
          deploymentSpecYaml: null,
          organizationId: params.organizationId,
          environmentId,
        },
      });
    }
    if (added || params.urlChanged) {
      await assertRemoteServerUrlAllowedByNetworkPolicy({
        serverType: params.server.serverType,
        serverUrl: params.server.serverUrl,
        environmentId,
        organizationId: params.organizationId,
      });
    }
  }
}
