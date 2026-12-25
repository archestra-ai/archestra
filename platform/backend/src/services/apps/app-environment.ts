/**
 * The environment a new app binds to and the check on binding it, shared by
 * POST /api/apps and the scaffold_app tool.
 */
import { AgentModel } from "@/models";
import {
  assertCanAssignEnvironment,
  resolveDefaultEnvironmentForNewResource,
} from "@/services/environments/environment";
import { ApiError } from "@/types";

/**
 * Authorize binding an app to `environmentId` (null = org default). Mirrors the
 * agent/knowledge-base/MCP-catalog path: org membership of the environment plus
 * a `use` grant on it are enforced by `assertCanAssignEnvironment`, which also
 * gates a restricted *default* environment.
 */
export async function assertEnvironmentAssignable(params: {
  userId: string;
  organizationId: string;
  environmentId: string | null;
}): Promise<void> {
  const { userId, organizationId, environmentId } = params;
  await assertCanAssignEnvironment({
    environmentId,
    organizationId,
    userId,
    resource: "app",
  });
}

/**
 * The environment a new app binds to. An explicit value in the body wins
 * (including a deliberate null, which means the default environment). Otherwise
 * the app follows the agent that will build it — the chat agent an
 * `openInChat` create hands it to — because that is the environment the agent
 * discovers tools in, so what `search_tools` just found is assignable to the
 * app it is building (the same binding `scaffold_app` makes for an app created
 * from chat). Only when there is no such agent, or its environment is one this
 * caller may not deploy to, does the org's configured landing environment for
 * new apps decide, and then the Default one.
 */
export async function resolveNewAppEnvironmentId(params: {
  userId: string;
  organizationId: string;
  requested: string | null | undefined;
  /** The chat agent that will build the app, when the create opens it in chat. */
  builderAgentId: string | null;
}): Promise<string | null> {
  const { userId, organizationId, requested, builderAgentId } = params;
  if (requested !== undefined) return requested;

  if (builderAgentId) {
    const agentEnvironmentId =
      await AgentModel.findEnvironmentId(builderAgentId);
    // A restricted environment the caller may not deploy to falls through to
    // the configured default rather than failing the create — inferring an
    // environment must never turn "New app" into a 403 (choosing that
    // environment explicitly is still refused by assertEnvironmentAssignable).
    if (
      agentEnvironmentId &&
      (await environmentIsAssignable({
        environmentId: agentEnvironmentId,
        organizationId,
        userId,
      }))
    ) {
      return agentEnvironmentId;
    }
  }

  return resolveDefaultEnvironmentForNewResource({
    organizationId,
    resource: "app",
    userId,
  });
}

/**
 * The boolean form of {@link assertEnvironmentAssignable}, for an environment
 * this route *inferred* rather than was handed: it falls back instead of
 * failing the request.
 */
async function environmentIsAssignable(params: {
  environmentId: string;
  organizationId: string;
  userId: string;
}): Promise<boolean> {
  try {
    await assertCanAssignEnvironment({ ...params, resource: "app" });
    return true;
  } catch (error) {
    if (error instanceof ApiError) return false;
    throw error;
  }
}
