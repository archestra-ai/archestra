import type { ArchestraContext } from "@/archestra-mcp-server/types";
import config from "@/config";
import logger from "@/logging";
import { OpenAppaSessionModel } from "@/models";
import {
  type AgentRuntimeCrossingRefusalReason,
  reportAgentRuntimeCrossingRefusal,
} from "@/observability/metrics/agent-runtime";
import { isOpenappaFailure } from "@/openappa/failure";
import type { OpenAppaSession } from "@/openappa/service";
import {
  addressRuntimeChild,
  loadChildReturns,
  returnRuntimeValue,
  returnSubagentValue,
  startRuntimeChild,
} from "@/openappa/service";
import { subagentChildSession } from "@/openappa/subagent-binding";
import { isUnenforcedSession } from "@/openappa/unenforced";
import {
  getGuardrailsDeployment,
  isGuardrailsV2Active,
} from "@/services/guardrails-deployment";
import type { AgentRunActorKind } from "@/types";
import { ApiError } from "@/types";
import {
  resolveRuntimeSessionForWorkspace,
  runtimeOpenAppaSession,
} from "./runtime-identity";

/** JavaScript UTF-16 code units, not UTF-8 bytes; larger output is withheld whole. */
const RUNTIME_OUTPUT_INLINE_LIMIT = 20_000;

export const SPAWN_TARGET_MISMATCH =
  "This spawn was classified for a runtime that is no longer the resolved target. No run was started.";

/**
 * Server-only source of a model-facing runtime crossing.
 * Set from a verified proxy proof, never from client metadata.
 */
export type RuntimeCrossing = {
  source: OpenAppaSession;
  callId: string;
  spawn: boolean;
};

/**
 * A refusal the caller is meant to read. Tool handlers surface it verbatim
 * through `crossingRefusal`; HTTP routes answer it as a conflict rather than
 * an internal error, because nothing on the server went wrong. One that
 * carries a classified OpenAPPA failure answers with that failure's status
 * and retry headers instead.
 */
class RuntimeCrossingRefusal extends ApiError {
  constructor(message: string, failure?: ApiError) {
    super(failure?.statusCode ?? 409, message);
    this.name = "RuntimeCrossingRefusal";
    if (failure) {
      this.shouldRetry = failure.shouldRetry;
      this.retryAfterSeconds = failure.retryAfterSeconds;
      this.cause = failure;
    }
  }
}

/** Shared with protected transfers so a held export refuses the same way a held read does. */
export function runtimeCrossingRefusal(message: string): Error {
  return new RuntimeCrossingRefusal(message);
}

function crossingFromContext(
  context: Pick<ArchestraContext, "openappaRuntimeCall">,
): RuntimeCrossing | undefined {
  const call = context.openappaRuntimeCall;
  if (!call?.session.session_id || !call.toolCallId) return undefined;
  return {
    source: call.session,
    callId: call.toolCallId,
    spawn: call.spawn,
  };
}

/**
 * A call without a proof comes from a client whose model requests did not pass
 * the proxy. The organization's setting for unrecognized clients decides it
 * here as it does there: such a caller has no session to bind, so it may only
 * open and use runtimes that have no parent (see `refuseUnrecognizedCaller`).
 */
export async function guardRuntimeCrossing(
  context: Pick<ArchestraContext, "openappaRuntimeCall">,
): Promise<
  | { kind: "inactive" }
  | { kind: "proof"; crossing: RuntimeCrossing }
  | { kind: "unrecognized" }
  | { kind: "refused"; reason: string }
> {
  if (!(await isGuardrailsV2Active())) return { kind: "inactive" };
  const crossing = crossingFromContext(context);
  if (crossing) {
    if (await isUnenforcedSession(crossing.source)) return { kind: "inactive" };
    return { kind: "proof", crossing };
  }
  const { unsupportedClientAction } = await getGuardrailsDeployment();
  if (unsupportedClientAction === "block") {
    return {
      kind: "refused",
      reason: reportCrossingRefusal({
        reason: "client_blocked",
        message:
          "Guardrails do not recognize this client, so the request was not sent. Send the client's model requests through the LLM Proxy, or ask an administrator to allow unrecognized clients.",
      }),
    };
  }
  return { kind: "unrecognized" };
}

/**
 * A runtime bound to a parent answers only to that parent's proof. Returns the
 * refusal for a caller without one, or undefined when the runtime has no
 * parent or OpenAPPA no longer governs its session. A runtime whose session
 * cannot be resolved is refused, not assumed to be unbound. Without a proof
 * the gateway cannot tell the parent from a stranger, so the refusal names the
 * missing proof, not a different session.
 *
 * A session that started while enforcement was off, or whose parent did,
 * gets no proof from the proxy, so its own calls and its
 * parent's carry none. The gateway asks the same question the proxy does, but
 * only reads: the proxy records the session on its own next request.
 */
export async function refuseUnrecognizedCaller(params: {
  organizationId: string;
  workspaceId: string | undefined;
}): Promise<string | undefined> {
  const resolved = params.workspaceId
    ? await resolveRuntimeSessionForWorkspace({
        organizationId: params.organizationId,
        workspaceId: params.workspaceId,
      })
    : null;
  if (!resolved) {
    return reportCrossingRefusal({
      reason: "unverified_session",
      message: UNVERIFIED_RUNTIME_SESSION,
      workspaceId: params.workspaceId,
    });
  }
  if (!resolved.session.parent_id) return undefined;
  if (await isUnenforcedSession(resolved.session)) return undefined;
  return reportCrossingRefusal({
    reason: "proof_missing",
    message: UNPROVEN_CALLER_ON_BOUND_RUNTIME,
    workspaceId: params.workspaceId,
  });
}

export function promptWithContract(
  task: string | null | undefined,
  contract: string | undefined,
): string | null | undefined {
  if (!contract) return task;
  if (!task) return contract;
  return `${contract}\n\n${task}`;
}

export function crossingRefusal(error: unknown): string | undefined {
  return error instanceof RuntimeCrossingRefusal ? error.message : undefined;
}

/** A refusal whose OpenAPPA failure says a new attempt can succeed. */
export function isTransientCrossingRefusal(error: unknown): boolean {
  return error instanceof RuntimeCrossingRefusal && error.shouldRetry === true;
}

/** Binds a new same-family child. Refusal throws before any process starts. */
export async function bindRuntimeChild(params: {
  crossing: RuntimeCrossing;
  organizationId: string;
  workspaceId: string;
  workloadName: string;
  actorKind: AgentRunActorKind;
  actorId: string;
}): Promise<string | undefined> {
  if (params.crossing.source.organization_id !== params.organizationId) {
    throw new RuntimeCrossingRefusal(
      reportCrossingRefusal({
        reason: "other_organization",
        message: OTHER_ORGANIZATION,
        workspaceId: params.workspaceId,
      }),
    );
  }
  if (!params.crossing.spawn) {
    throw new RuntimeCrossingRefusal(
      reportCrossingRefusal({
        reason: "not_a_spawn",
        message: NOT_A_SPAWN,
        workspaceId: params.workspaceId,
        parentSessionId: params.crossing.source.session_id,
      }),
    );
  }
  const session = runtimeOpenAppaSession({
    organizationId: params.organizationId,
    workspaceId: params.workspaceId,
    workloadName: params.workloadName,
    actorKind: params.actorKind,
    actorId: params.actorId,
    parentId: params.crossing.source.session_id,
  });
  try {
    const bound = await startRuntimeChild({
      session,
      spawnCallId: params.crossing.callId,
    });
    return bound.contract;
  } catch (error) {
    if (error instanceof RuntimeCrossingRefusal) throw error;
    if (error instanceof ApiError) {
      // A classified failure keeps its text, status and retry headers. It
      // stays a crossing refusal, so a launch stops instead of binding again.
      const classified = isOpenappaFailure(error) ? error : undefined;
      throw new RuntimeCrossingRefusal(
        reportCrossingRefusal({
          reason: "unbindable",
          message:
            classified?.message ??
            "The protected runtime could not be bound. No input was delivered; inspect the guardrail decision before requesting a new launch.",
          workspaceId: params.workspaceId,
          parentSessionId: params.crossing.source.session_id,
        }),
        classified,
      );
    }
    throw error;
  }
}

/**
 * Joins the current parent label into a registered child.
 * Callers must not inject message or file bytes until this resolves.
 */
export async function admitRuntimeSteer(params: {
  crossing: RuntimeCrossing;
  organizationId: string;
  workspaceId: string;
}): Promise<OpenAppaSession> {
  const relation = await classifyRuntimeCaller(params);
  if (relation.kind === "refused") {
    throw new RuntimeCrossingRefusal(relation.reason);
  }
  if (relation.kind === "producer") return relation.child;
  // Each session addresses its own child, so the caller's label reaches the
  // run through every helper between them, as it would had each one passed
  // the message on itself.
  const chain = [params.crossing.source, ...relation.via, relation.child];
  try {
    for (const [hop, session] of chain.slice(0, -1).entries()) {
      await addressRuntimeChild({
        session,
        childSessionId: chain[hop + 1].session_id,
        operationId:
          hop === 0
            ? params.crossing.callId
            : `relay:${params.crossing.callId}`,
      });
    }
  } catch (error) {
    if (error instanceof ApiError) {
      throw new RuntimeCrossingRefusal(
        reportCrossingRefusal({
          reason: "address_refused",
          message: error.message,
          workspaceId: params.workspaceId,
          parentSessionId: params.crossing.source.session_id,
        }),
      );
    }
    throw error;
  }
  return relation.child;
}

export async function classifyRuntimeCaller(params: {
  crossing: RuntimeCrossing;
  organizationId: string;
  workspaceId: string;
}): Promise<
  | { kind: "producer"; child: OpenAppaSession }
  | {
      kind: "parent";
      child: OpenAppaSession;
      /**
       * The helper subagents between the caller and the run, outermost first:
       * empty when the caller started the run itself. Input and output cross
       * every one of them in turn.
       */
      via: HelperSession[];
    }
  | RuntimeCallerRefusal
> {
  const refuse = (
    cause: RuntimeCallerRefusal["cause"],
    message: string,
  ): RuntimeCallerRefusal => ({
    kind: "refused",
    cause,
    reason: reportCrossingRefusal({
      reason: cause,
      message,
      workspaceId: params.workspaceId,
      parentSessionId: params.crossing.source.session_id,
    }),
  });
  if (params.crossing.source.organization_id !== params.organizationId) {
    return refuse("other_organization", OTHER_ORGANIZATION);
  }
  const resolved = await resolveRuntimeSessionForWorkspace({
    organizationId: params.organizationId,
    workspaceId: params.workspaceId,
  });
  if (!resolved) {
    return refuse("unverified_session", UNVERIFIED_RUNTIME_SESSION);
  }
  if (
    params.crossing.source.session_id === resolved.session.session_id &&
    params.crossing.source.caller_id === resolved.session.caller_id
  ) {
    return { kind: "producer", child: resolved.session };
  }
  if (!resolved.session.parent_id) {
    return refuse(
      "unparented",
      `This run was started outside any Guardrails session, so this conversation cannot read its output or send it input; nothing from the run was returned. A person can read the output on the run page: ${config.frontendBaseUrl}/chat/runs/${params.workspaceId}.`,
    );
  }
  if (resolved.session.parent_id === params.crossing.source.session_id) {
    return { kind: "parent", child: resolved.session, via: [] };
  }
  // A helper subagent of this conversation may have started the run: an
  // orchestrator the conversation delegated to, which picked the worker. The
  // helper's turn is over, but the run still answers to the conversation the
  // person is in, through the helper's own session.
  const via = await helperChain({
    source: params.crossing.source,
    runParentId: resolved.session.parent_id,
  });
  if (!via) {
    return refuse(
      "different_session",
      `Another conversation started this run, and only that conversation can read its output or send it input; nothing was sent and nothing from the run was returned. A person can read the run and send it input on the run page: ${config.frontendBaseUrl}/chat/runs/${params.workspaceId}.`,
    );
  }
  return { kind: "parent", child: resolved.session, via };
}

/** An in-process subagent's session, which always names its parent. */
type HelperSession = OpenAppaSession & { parent_id: string };

/** How many helpers may stand between a conversation and a run. */
const MAX_HELPER_DEPTH = 4;

/**
 * The in-process subagents that lead from `source` down to the session that
 * started a run, outermost first, or null when `source` is not their
 * ancestor. Only sessions a parent's own spawn opened count (their id is the
 * parent's plus the spawn call): a runtime workspace or a client's native
 * child between the two has an agent of its own to pass input on.
 */
async function helperChain(params: {
  source: OpenAppaSession;
  runParentId: string;
}): Promise<HelperSession[] | null> {
  const sessionIds: string[] = [];
  let current = params.runParentId;
  while (current !== params.source.session_id) {
    if (sessionIds.length === MAX_HELPER_DEPTH) return null;
    const row = await OpenAppaSessionModel.familySession({
      organizationId: params.source.organization_id,
      sessionId: current,
      callerId: params.source.caller_id,
    });
    const marker = row?.parentId ? `${row.parentId}:agent:` : null;
    if (!row?.parentId || !marker || !current.startsWith(marker)) return null;
    sessionIds.unshift(current);
    current = row.parentId;
  }
  const chain: HelperSession[] = [];
  let parent = params.source;
  for (const sessionId of sessionIds) {
    const helper = subagentChildSession(
      parent,
      sessionId.slice(`${parent.session_id}:agent:`.length),
    );
    // The stored id is the authority; a spawn call id that does not rebuild
    // it exactly is not this parent's in-process child.
    if (helper.session_id !== sessionId) return null;
    chain.push(helper);
    parent = helper;
  }
  return chain;
}

type RuntimeCallerRefusal = {
  kind: "refused";
  cause:
    | "other_organization"
    | "unverified_session"
    | "unparented"
    | "different_session";
  reason: string;
};

export async function crossRuntimeOutput(params: {
  crossing: RuntimeCrossing;
  organizationId: string;
  workspaceId: string;
  taskId: string;
}): Promise<
  | { kind: "producer" }
  /** The child started while enforcement was off: its output is ungoverned. */
  | { kind: "ungoverned" }
  | { kind: "admitted"; value: string }
  | { kind: "withheld"; reason: string }
  | RuntimeCallerRefusal
> {
  const relation = await classifyRuntimeCaller(params);
  if (relation.kind === "refused") return relation;
  if (relation.kind === "producer") return { kind: "producer" };
  if (await isUnenforcedSession(relation.child)) return { kind: "ungoverned" };
  const prefix = `runtime-return:${params.taskId}:`;
  // The run returns to the session that started it: the caller, or the
  // innermost helper between them.
  const runParent = relation.via.at(-1) ?? params.crossing.source;
  const records = await loadChildReturns({
    organizationId: params.organizationId,
    parentSessionId: runParent.session_id,
    childSessionId: relation.child.session_id,
    operationPrefix: prefix,
  });
  const matches = records.filter(
    (record) =>
      record.childSessionId === relation.child.session_id &&
      record.operationId?.startsWith(prefix),
  );
  // Native lookup is newest-first and returns the latest matching admitted row.
  const last = matches[0];
  const withheld = (message: string) => ({
    kind: "withheld" as const,
    reason: reportCrossingRefusal({
      reason: "withheld",
      message,
      workspaceId: params.workspaceId,
      parentSessionId: params.crossing.source.session_id,
    }),
  });
  if (!last) {
    return withheld(
      "This turn has no admitted result yet. The raw output was not returned.",
    );
  }
  if (last.value.length > RUNTIME_OUTPUT_INLINE_LIMIT) {
    return withheld(
      "The admitted result is too large to inline. It was not truncated.",
    );
  }
  // What a helper's run returned reaches the caller as that helper's own
  // return would: each helper offers it to its parent, under the return
  // contract that parent gave it, innermost first. The run's label is already
  // in the helper's, from the crossing that admitted the result to it.
  let value = last.value;
  for (const helper of [...relation.via].reverse()) {
    const crossed = await returnSubagentValue({
      session: helper,
      // One operation per returned turn, so reading it again replays.
      operationId: `relay-${last.operationId ?? prefix}`,
      value,
    });
    if (crossed.kind === "deferred") {
      return withheld(
        "This conversation deferred what its subagent returns, so the run's result waits for that decision. The raw output was not returned.",
      );
    }
    if (crossed.kind === "held") {
      return withheld(
        crossed.busy
          ? "The run's result cannot cross yet: a tool call is still open. Ask again once it finishes. The raw output was not returned."
          : `The run's result was not admitted to this conversation. The raw output was not returned.\n\nGuardrails ruling: ${crossed.reason.trim()}`,
      );
    }
    value = crossed.value;
  }
  return { kind: "admitted", value };
}

/**
 * Crosses exact file bytes. Held or unavailable does not release the original.
 * The ruling travels with the refusal: it is the same model-facing text a
 * blocked tool call gets, and it carries the remedy offers the caller can act on.
 * A runtime that is mid-call cannot return anything yet: `busy` lets the caller
 * keep the bytes and cross them once the runtime is idle, instead of refusing.
 */
export async function crossRuntimeFile(params: {
  child: OpenAppaSession;
  operationId: string;
  value: string;
}): Promise<{ kind: "admitted"; value: string } | { kind: "busy" }> {
  const result = await returnRuntimeValue({
    session: params.child,
    operationId: params.operationId,
    value: params.value,
  });
  if (result.kind === "admitted") return result;
  if (result.busy) return { kind: "busy" };
  throw new RuntimeCrossingRefusal(
    reportCrossingRefusal({
      reason: "held",
      message: heldFileRefusal(result.reason),
      childSessionId: params.child.session_id,
      parentSessionId: params.child.parent_id,
    }),
  );
}

/** Shared with protected transfers so both file paths explain a hold the same way. */
export function heldFileRefusal(reason: string): string {
  return `The protected file could not be admitted. No original bytes were returned.\n\nGuardrails ruling: ${reason.trim()}`;
}

/**
 * Logs and counts one refused or held runtime crossing, then returns the text
 * the caller sees. Every refusal at the runtime boundary goes through here
 * once, so a refusal is never silent in the backend log.
 */
export function reportCrossingRefusal(params: {
  reason: AgentRuntimeCrossingRefusalReason;
  message: string;
  workspaceId?: string;
  childSessionId?: string;
  parentSessionId?: string;
}): string {
  const { message, ...fields } = params;
  logger.info(fields, "Guardrails refused an Agent Runtime crossing");
  reportAgentRuntimeCrossingRefusal(params.reason);
  return message;
}

/** Shared with the gateway's start path, which refuses the same case. */
export const NOT_A_SPAWN =
  "This start was not classified as a protected spawn. No runtime was started.";

/** Shared with the gateway's steer path, which refuses the same case. */
export const UNVERIFIED_RUNTIME_SESSION =
  "This runtime session could not be verified. The request was refused.";

const OTHER_ORGANIZATION = "The source belongs to another organization.";

const UNPROVEN_CALLER_ON_BOUND_RUNTIME =
  "This runtime is bound to a Guardrails session, and this call carried no proof of its source. The request was refused. Only a tool call from the run's own model, or from the conversation that started the run, carries that proof when its model requests go through the LLM Proxy. A script cannot make this call.";
