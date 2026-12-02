import { HookFileModel } from "@/models";
import { requireAgentAccess } from "@/services/agent-access";
import { ApiError, type InsertHookFile, type UpdateHookFile } from "@/types";
import { isUniqueConstraintError } from "@/utils/db";

type HookCaller = { userId: string; organizationId: string };

/** The hooks of an agent the caller may read. */
export async function listHooks(params: HookCaller & { agentId: string }) {
  await requireAgentAccess({ ...params, action: "read" });
  return HookFileModel.listByAgent(params.agentId, params.organizationId);
}

/** A new hook on an agent the caller may update. */
export async function createHook(
  params: HookCaller & { hook: Omit<InsertHookFile, "organizationId"> },
) {
  const { hook, ...caller } = params;
  await requireAgentAccess({
    ...caller,
    agentId: hook.agentId,
    action: "update",
  });
  return withUniqueHookConflict(() =>
    HookFileModel.create({ ...hook, organizationId: caller.organizationId }),
  );
}

export async function updateHook(
  params: HookCaller & { id: string; changes: UpdateHookFile },
) {
  const { id, changes, ...caller } = params;
  await findHookToChange({ ...caller, id });
  const hook = await withUniqueHookConflict(() =>
    HookFileModel.update({
      id,
      organizationId: caller.organizationId,
      data: changes,
    }),
  );
  if (!hook) {
    throw new ApiError(404, "Hook not found");
  }
  return hook;
}

export async function deleteHook(params: HookCaller & { id: string }) {
  const { id, ...caller } = params;
  await findHookToChange({ ...caller, id });
  if (!(await HookFileModel.delete(id, caller.organizationId))) {
    throw new ApiError(404, "Hook not found");
  }
}

/** A hook of the caller's organization on an agent the caller may update. */
async function findHookToChange(params: HookCaller & { id: string }) {
  const existing = await HookFileModel.findById(
    params.id,
    params.organizationId,
  );
  if (!existing) throw new ApiError(404, "Hook not found");
  await requireAgentAccess({
    userId: params.userId,
    organizationId: params.organizationId,
    agentId: existing.agentId,
    action: "update",
  });
  return existing;
}

/**
 * Translate the `(agent_id, event, file_name)` unique-constraint violation into
 * a 409 for create/update; rethrow anything else.
 */
async function withUniqueHookConflict<T>(op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new ApiError(
        409,
        "A hook for this agent, event, and file name already exists",
      );
    }
    throw err;
  }
}
