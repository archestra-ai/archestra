import { isDeepStrictEqual } from "node:util";
import type { AgentRuntime, AgentRuntimeOption, AgentType } from "@/types";
import { ApiError } from "@/types";
import {
  assertAgentRuntimeTiersExist,
  assertCanBindRuntimeCredentials,
  requireAgentRuntimePermission,
} from "./agent-config-validation";
import {
  applyAgentRuntimeAccess,
  assertAccountLockWrite,
  withStoredAccountLock,
} from "./agent-runtime-access";

/**
 * Check a write of an agent's runtime alternatives and return what to store.
 *
 * An alternative is a whole runtime a run can ask for by name, so each one
 * passes every check the agent's own runtime passes when it is saved: the
 * caller may use that runtime, its tiers exist, and the caller may bind the
 * credentials it declares. The REST routes and the agent tools both store
 * alternatives through here.
 *
 * An alternative is also a way around the agent's account lock: a run that
 * picks it leaves the runtime the lock was set on. So an alternative that
 * differs from the agent's own runtime in its lock, its account or the
 * runtime it runs on passes the lock rule as a move of the agent from its own
 * runtime to that one. A new alternative that names no lock takes the
 * agent's. One stored as it already is was checked when it was written.
 *
 * `undefined` leaves the stored alternatives as they are, except that an
 * agent whose own runtime is removed keeps none: there is no default left
 * for them to be alternatives to.
 */
export async function prepareAgentRuntimeOptionsWrite(params: {
  organizationId: string;
  userId: string;
  agentType: AgentType;
  isAdmin: boolean;
  options: AgentRuntimeOption[] | null | undefined;
  previous: AgentRuntimeOption[] | null | undefined;
  /** The agent's own runtime once this write is stored. */
  runtime: AgentRuntime | null | undefined;
}): Promise<AgentRuntimeOption[] | null | undefined> {
  if (params.options === undefined) {
    return params.runtime == null && params.previous?.length ? null : undefined;
  }
  if (params.options === null || params.options.length === 0) return null;
  if (params.runtime == null) {
    throw new ApiError(
      400,
      "Runtime options need the agent to run in Agent Runtime: set its runtime first",
    );
  }

  const prepared: AgentRuntimeOption[] = [];
  for (const option of params.options) {
    const previous =
      params.previous?.find((stored) => stored.name === option.name)?.runtime ??
      null;
    const runtime = await applyAgentRuntimeAccess({
      organizationId: params.organizationId,
      userId: params.userId,
      runtime: withStoredAccountLock({
        runtime: option.runtime,
        previous: previous ?? params.runtime,
      }),
      previous,
    });
    if (!isDeepStrictEqual(runtime, previous)) {
      await assertAccountLockWrite({
        organizationId: params.organizationId,
        userId: params.userId,
        previous: { runtime: params.runtime, llmApiKeyId: null, modelId: null },
        runtime,
        account: {},
      });
    }
    await requireAgentRuntimePermission({
      agentType: params.agentType,
      runtime,
      isAdmin: params.isAdmin,
    });
    await assertAgentRuntimeTiersExist({
      runtime,
      organizationId: params.organizationId,
    });
    await assertCanBindRuntimeCredentials({
      organizationId: params.organizationId,
      userId: params.userId,
      previous,
      next: runtime,
    });
    prepared.push({ name: option.name, runtime });
  }
  return prepared;
}
