import { randomUUID } from "node:crypto";
import {
  DEFAULT_APP_NAME,
  followAgentCatalogImage,
  nextLargerAgentRuntimeTier,
  resolveAgentCatalogId,
  toPlaceholderTitle,
  withClaudeAccountItRuns,
} from "@archestra/shared";
import type { A2AExecuteResult } from "@/agents/a2a-executor";
import type { A2AActor } from "@/agents/a2a/a2a-base";
import { settleFailedA2ATask } from "@/agents/a2a/a2a-task-settlement";
import { notifyRunStartedWithoutConnection } from "@/agents/task-completion-watcher";
import config from "@/config";
import { isTransientObservationError } from "@/k8s/agent-runtime/manager";
import {
  describeK8sApiError,
  isK8sNotFoundError,
  isTransientK8sApiError,
} from "@/k8s/shared";
import logger from "@/logging";
import {
  A2ATaskModel,
  AgentModel,
  AgentRunInputModel,
  AgentRunModel,
  AgentTeamModel,
  AgentWorkspaceModel,
  EnvironmentModel,
  InteractionModel,
  LimitModel,
  OrganizationModel,
} from "@/models";
import {
  reportAgentRuntimeProvisioned,
  reportAgentRuntimeStarted,
  reportAgentRuntimeTerminated,
} from "@/observability/metrics/agent-runtime";
import { productAnalytics } from "@/observability/product-analytics";
import { updateActiveChatSpanAgent } from "@/observability/tracing/chat";
import { resolveEffectiveNetworkPolicy } from "@/services/environments/network-policy";
import type {
  Agent,
  AgentRunCompletionTarget,
  AgentRunLimitsRequest,
  AgentRunRecord,
  AgentRunTrigger,
  AgentType,
  ResolvedAgentRuntime,
} from "@/types";
import {
  type AgentRunLimits,
  type AgentRuntimeOption,
  ApiError,
  DEFAULT_AGENT_RUNTIME_OPTION_NAME,
  OWN_ACCOUNT_ONLY,
} from "@/types";
import { trackBackgroundWork } from "@/utils/background-work";
import {
  continueInterruptedTurn,
  continuesAfterInterruption,
} from "./auto-continue";
import {
  type AgentRuntimeBackendDriver,
  prepareAgentRuntimeBackendDriver,
  resolveAgentRuntimeBackendDriver,
} from "./backends";
import { preflightAgentRuntimeCredentials } from "./credentials";
import { type AgentRunLlmUsage, buildAgentRunLaunchSpec } from "./launch-spec";
import { AgentRuntimeOutputCapture } from "./output-capture";
import { canLaunchAgentRuntimeModel, runSetsOwnClaudeToken } from "./preflight";
import {
  agentRunFailure,
  classifyAgentRunFailure,
  tagAgentRunFailure,
} from "./run-failure";
import { constructStableRunName } from "./runtime-contract";
import {
  admitRuntimeSteer,
  bindRuntimeChild,
  isTransientCrossingRefusal,
  promptWithContract,
  type RuntimeCrossing,
} from "./runtime-crossing";
import {
  runtimeOpenAppaSession,
  stampRuntimeBinding,
} from "./runtime-identity";
import {
  agentRuntimeAllowedTiers,
  organizationAgentRuntimeTiers,
  resolveAgentRunLimits,
  resolveRunWorkspaceGiB,
  tierWorkspaceGiB,
} from "./runtime-tiers";
import { stalledTurnReason, watchForStalledTurn } from "./stall-watch";
import { subagentLoadBalancer } from "./subagent-load-balancer";
import { generateAgentRunTitle } from "./title";
import { agentRunTranscriptStore } from "./transcript-store";

export interface SubagentExecutionPolicy {
  /** Calling gateway or orchestrator agent ID for distributed load-balancer state updates. */
  callerAgentId?: string;
  /** Resolved per-user/team/org scope key for distributed load-balancer state updates. */
  scopeKey?: string;
  /** Assigned runtime subagent pool on the caller for distributed queue reconciliation. */
  assignedAgentIds?: string[];
  /** Dispatch counter value when this run was planned, used to detect intervening claims. */
  plannedDispatchCount?: number | null;
  /** Number of automatic retries on the same subagent for retriable failures (0–3). */
  retries?: number;
  /** Ordered fallback runtime subagent IDs to try if the current subagent fails. */
  fallbackAgentIds?: string[];
  /** Original requested limits from the caller, used when resolving limits on a fallback subagent. */
  requestedLimits?: AgentRunLimitsRequest;
  /** Ephemeral credentials scoped per subagent ID. */
  ephemeralCredentialsByAgentId?: Record<string, Record<string, string>>;
  /** Called if all launch attempts fail without starting a runtime session. */
  onLaunchFailed?: () => Promise<void>;
}

/**
 * Start one delegated A2A task through its configured run backend.
 *
 * This is the `executeRun` the A2A task lifecycle already injects, swapped for
 * an isolated run-backed one. Everything above it — the compare-and-set state
 * machine, the response artifact, the durable event log, cancellation, push
 * notifications and SSE subscribers — is unchanged, because the lifecycle only
 * ever knew that contract.
 *
 * The session is started and then followed: its stdout becomes the task's
 * streamed text, and abort tears the run down.
 */
async function startAgentRunSession(params: {
  runtime: ResolvedAgentRuntime;
  /** The caller's resolved limits; absent means the Agent's own. */
  limits?: AgentRunLimits | null;
  taskId: string;
  agentId: string;
  actor: A2AActor;
  organizationId: string;
  projectId?: string | null;
  completionTarget?: AgentRunCompletionTarget;
  /** Name of the agent's runtime alternative `runtime` was resolved from. */
  runtimeOption?: string | null;
  onRuntimeSessionCreated?: RuntimeSessionCreatedCallback;
  task?: string | null;
  title?: string;
  runMode: "interactive" | "one_shot";
  modelId: string | null;
  llmApiKeyId: string | null;
  titleUserId?: string;
  resumeFromTaskId?: string;
  runtimeCrossing?: RuntimeCrossing;
  ephemeralCredentials?: Record<string, string>;
  settleTaskOnFailure?: boolean;
  shouldSettleLaunchFailure?: (failure: unknown) => Promise<boolean> | boolean;
  replacePriorAttempt?: boolean;
  boundContract?: { resolved: boolean; contract?: string };
  abortSignal?: AbortSignal;
  /** Called once the turn's sandbox session is running, with what it runs on. */
  onSessionStarted?: (llmUsage: AgentRunLlmUsage) => void;
}): Promise<AgentRunRecord> {
  const backend = await prepareAgentRuntimeBackendDriver(
    params.runtime.backend,
  );

  const environment = params.runtime.environmentId
    ? await EnvironmentModel.findByIdForOrganization(
        params.runtime.environmentId,
        params.organizationId,
      )
    : null;
  const organization = await OrganizationModel.getById(params.organizationId);
  const runtimeScope = backend.resolveRuntimeScope({
    agentScope: params.runtime.runtimeNamespace,
    environmentScope: environment?.namespace,
    organizationRuntimeScope: organization?.agentRuntimeNamespace,
    organizationScope: organization?.defaultEnvironmentNamespace,
  });
  const effectiveNetworkPolicy = await resolveEffectiveNetworkPolicy({
    organizationId: params.organizationId,
    agentNetworkPolicy: params.runtime.agentNetworkPolicy,
    environmentId: params.runtime.environmentId,
    environmentNetworkPolicy: environment?.networkPolicy,
    defaultNetworkPolicy: organization?.defaultNetworkPolicy,
  });
  const inputFiles = await AgentRunInputModel.findByTaskId(params.taskId);
  const runId = randomUUID();

  const priorRun = params.resumeFromTaskId
    ? await AgentRunModel.findByTaskId(params.resumeFromTaskId)
    : null;
  const workspace = priorRun
    ? await AgentWorkspaceModel.findByWorkloadName(priorRun.workloadName)
    : null;
  if (
    params.resumeFromTaskId &&
    (!priorRun ||
      !workspace ||
      workspace.organizationId !== params.organizationId ||
      workspace.actorKind !== params.actor.kind ||
      workspace.actorId !== params.actor.id ||
      workspace.agentId !== params.agentId ||
      workspace.runtimeScope !== runtimeScope)
  )
    throw tagAgentRunFailure(
      new ApiError(
        409,
        "The prior run is unavailable for this actor, Agent, or environment",
      ),
      "run.resume_refused",
    );

  let task = params.task;
  if (params.runtimeCrossing && !params.resumeFromTaskId) {
    if (params.boundContract?.resolved) {
      task = promptWithContract(task, params.boundContract.contract);
    } else {
      const agent = await AgentModel.findById(params.agentId);
      if (!agent) throw new ApiError(404, "Agent not found");
      const contract = await bindRuntimeChild({
        crossing: params.runtimeCrossing,
        organizationId: params.organizationId,
        workspaceId: params.taskId,
        workloadName: constructStableRunName(agent.name, params.taskId),
        actorKind: params.actor.kind,
        actorId: params.actor.id,
      });
      if (params.boundContract) {
        params.boundContract.resolved = true;
        params.boundContract.contract = contract;
      }
      task = promptWithContract(task, contract);
    }
  }

  // A continuation keeps the first turn's tier and limits; its workspace
  // already has that size and that expiry.
  const tiers = await organizationAgentRuntimeTiers(params.organizationId);
  const chosen =
    priorRun?.runtimeLimits ??
    params.limits ??
    resolveAgentRunLimits({ runtime: params.runtime, tiers });
  const limits = withWorkspaceSize({
    limits: chosen,
    // The volume a run is told about is the one it has: a new run's comes
    // from the tiers its volume is sized from, read once here; a
    // continuation's was recorded when its workspace was created, and a
    // workspace from before sizes were recorded has none.
    workspaceGiB: priorRun
      ? priorRun.runtimeLimits?.workspaceGiB
      : resolveRunWorkspaceGiB(chosen.tier, tiers),
  });
  const {
    spec,
    virtualApiKeyId,
    gatewayTokenId,
    boundLlm,
    llmUsage,
    unavailableCredentials,
  } = await buildAgentRunLaunchSpec({
    runtime: params.runtime,
    limits,
    tiers,
    taskId: params.taskId,
    runId,
    agentId: params.agentId,
    actor: params.actor,
    organizationId: params.organizationId,
    runtimeScope,
    environment,
    organization,
    effectiveNetworkPolicy,
    appName: organization?.appName ?? DEFAULT_APP_NAME,
    task,
    runMode: params.runMode,
    inputFiles,
    ephemeralCredentials: params.ephemeralCredentials,
    ...(workspace
      ? {
          workspaceId: workspace.id,
          runtimeSession: runtimeOpenAppaSession({
            organizationId: params.organizationId,
            workspaceId: workspace.id,
            workloadName: workspace.workloadName,
            actorKind: workspace.actorKind,
            actorId: workspace.actorId,
          }),
        }
      : {}),
  });

  if (workspace) {
    spec.frozenName = workspace.workloadName;
    // A new turn does not buy another full workspace lifetime. Keep the UI's
    // run deadline aligned with the original controller shutdown timestamp.
    spec.activeDeadlineSeconds = Math.max(
      1,
      Math.ceil((workspace.expiresAt.getTime() - Date.now()) / 1000),
    );
  }
  // The image sends this value as X-Archestra-Session-Id; it is the key of
  // the run's LLM session (see agentRunLlmSessionId).
  spec.env.ARCHESTRA_AGENT_RUNTIME_WORKSPACE_ID = spec.frozenName;
  if (params.replacePriorAttempt) {
    spec.replacePriorAttempt = true;
  }

  // The row lands before the workload: it is what teardown reads to find the
  // objects, so a crash between the two must leave a record, not an orphan.
  // On a retry or failover (`replacePriorAttempt: true`), `AgentRunModel.create`
  // deletes the previous attempt's `agent_workspaces` and `agent_runs` rows in
  // the same transaction that inserts `session`, and `AgentWorkspaceModel.create`
  // below inserts the next workspace only after that transaction commits.
  const resumeWithoutPrompt = Boolean(priorRun && !params.task?.trim());
  const placeholderTitle =
    params.title ??
    (resumeWithoutPrompt && priorRun
      ? priorRun.title
      : toPlaceholderTitle(params.task ?? "Run"));
  const session = await AgentRunModel.create({
    id: runId,
    organizationId: params.organizationId,
    taskId: params.taskId,
    agentId: params.runtime.agentId,
    actorKind: params.actor.kind,
    actorId: params.actor.id,
    actorUserId: params.actor.kind === "user" ? params.actor.id : null,
    // Only an application's own token: a person's token keeps the run theirs.
    oauthClientId: params.actor.oauthExecution?.clientId ?? null,
    title: placeholderTitle,
    projectId: params.projectId,
    workloadName: spec.frozenName,
    backend: backend.name,
    runtimeScope,
    activeDeadlineSeconds: spec.activeDeadlineSeconds,
    runtimeLimits: limits,
    virtualApiKeyId,
    gatewayTokenId,
    completionTarget: params.completionTarget,
    runtimeOption: params.runtimeOption ?? null,
    unavailableCredentials:
      unavailableCredentials.length > 0 ? unavailableCredentials : null,
    replacePriorAttempt: params.replacePriorAttempt,
  });

  if (params.title === undefined && !resumeWithoutPrompt) {
    trackBackgroundWork(
      generateAgentRunTitle({
        taskId: params.taskId,
        workloadName: spec.frozenName,
        prompt: params.task ?? "Run",
        organizationId: params.organizationId,
        userId: params.titleUserId,
        // On the account the run is bound to: the agent's own pair is not
        // what a run uses where its runtime, or the person, sets another.
        // A run on a person's Claude subscription binds no provider key and
        // keeps the agent's own pair.
        modelId: boundLlm ? boundLlm.modelId : params.modelId,
        llmApiKeyId: boundLlm ? boundLlm.llmApiKeyId : params.llmApiKeyId,
      })
        .then((title) =>
          AgentRunModel.updateTitleIfCurrent({
            taskId: params.taskId,
            expectedTitle: placeholderTitle,
            title,
          }),
        )
        .catch((error) => {
          logger.warn(
            { error, taskId: params.taskId },
            "Could not generate an Agent run title",
          );
        }),
    );
  }

  let claimedWorkspace = false;
  let createdWorkspace:
    | Awaited<ReturnType<typeof AgentWorkspaceModel.create>>
    | undefined;
  try {
    if (workspace) {
      const claimed = await AgentWorkspaceModel.claim({
        id: workspace.id,
        organizationId: params.organizationId,
        actorKind: params.actor.kind,
        actorId: params.actor.id,
        agentId: params.agentId,
        taskId: params.taskId,
      });
      if (!claimed)
        // The route checked retention before starting, so a lost claim is
        // almost always a concurrent turn; an expired workspace is refused
        // synchronously on the next attempt.
        throw tagAgentRunFailure(
          new ApiError(
            409,
            "This Agent is already in use or its saved files have reached their retention deadline",
          ),
          "run.workspace_busy",
        );
      claimedWorkspace = true;
      await notifyRuntimeSessionCreated(params, workspace.id);
      const previous = await AgentRunModel.findByTaskId(workspace.lastTaskId);
      if (previous?.virtualApiKeyId)
        await cleanupAgentRun(previous, { requireTranscript: true });
      if (params.runtimeCrossing) {
        await admitRuntimeSteer({
          crossing: params.runtimeCrossing,
          organizationId: params.organizationId,
          workspaceId: workspace.id,
        });
      }
      await stampRuntimeBinding({
        spec,
        organizationId: params.organizationId,
        workspaceId: workspace.id,
        taskId: params.taskId,
      });
      await backend.continueRun({ session, spec });
    } else {
      // Inserted after AgentRunModel.create commits so any prior attempt's
      // agent_workspaces row (whether from launch failure or post-launch
      // waitForCompletion failure) was already removed in that transaction.
      createdWorkspace = await AgentWorkspaceModel.create({
        // The initial public run URL is the permanent session URL.
        id: params.taskId,
        organizationId: params.organizationId,
        agentId: params.agentId,
        actorKind: params.actor.kind,
        actorId: params.actor.id,
        backend: backend.name,
        runtimeScope,
        workloadName: spec.frozenName,
        activeTaskId: params.taskId,
        lastTaskId: params.taskId,
        expiresAt: new Date(
          Date.now() +
            (spec.activeDeadlineSeconds ??
              config.agentRuntime.defaultTtlHours * 3600) *
              1000,
        ),
      });
      await notifyRuntimeSessionCreated(params, createdWorkspace.id);
      await stampRuntimeBinding({
        spec,
        organizationId: params.organizationId,
        workspaceId: createdWorkspace.id,
        taskId: params.taskId,
      });
      await backend.launch(spec);
      await backend.stageInputs({ session, inputs: inputFiles });
    }
  } catch (error) {
    const launchFailure = describeLaunchFailure(error);
    const shouldSettle = params.shouldSettleLaunchFailure
      ? await params.shouldSettleLaunchFailure(launchFailure)
      : params.settleTaskOnFailure !== false && !params.abortSignal?.aborted;
    // Settle the task before cleanup is visible: the reconciler cancels any
    // unfinished task whose workspace is being deleted, which would otherwise
    // replace this launch error with a generic reason.
    if (shouldSettle) {
      await recordLaunchFailure({
        taskId: params.taskId,
        failure: launchFailure,
      });
    }
    // A publication can succeed before its exec connection fails. Keep the
    // claim until stopping that possibly-running turn has been acknowledged.
    try {
      let suspended = false;
      if (claimedWorkspace) {
        suspended = (await backend.stopRun(session)) === "suspended";
        if (!suspended)
          suspended = await suspendStoppedRun({ backend, session });
      }
      if (workspace) {
        await backend.releaseRun(session);
        if (claimedWorkspace)
          await AgentWorkspaceModel.release({
            workloadName: session.workloadName,
            taskId: session.taskId,
            suspended,
          });
        await AgentRunModel.close({ id: session.id });
      } else if (shouldSettle || params.abortSignal?.aborted) {
        if (createdWorkspace)
          await AgentWorkspaceModel.transition({
            id: createdWorkspace.id,
            from: "active",
            to: "deleting",
          });
        await backend.teardown(session);
        if (createdWorkspace)
          await AgentWorkspaceModel.transition({
            id: createdWorkspace.id,
            from: "deleting",
            to: "deleted",
          });
        await AgentRunModel.close({ id: session.id });
      } else {
        // A retry or fallback will continue using this taskId. Tear down the
        // failed attempt and mark its workspace deleted without entering
        // "deleting" while the task is still working (so the reconciler never
        // cancels the task), and close the run row rather than deleting it so
        // the orphan reaper still sees an agent_runs row until the next
        // attempt's AgentRunModel.create transaction replaces it.
        await backend.teardown(session);
        if (createdWorkspace)
          await AgentWorkspaceModel.transition({
            id: createdWorkspace.id,
            from: "active",
            to: "deleted",
          });
        await AgentRunModel.close({ id: session.id });
      }
    } catch (cleanupError) {
      // Leave the session open for terminal reconciliation, including failed
      // stop/revoke attempts. Never release another task's workspace claim.
      logger.warn(
        { error: cleanupError, sessionId: session.id },
        "Cleanup after a failed Agent Runtime launch will retry",
      );
    }
    throw launchFailure;
  }

  params.onSessionStarted?.(llmUsage);
  // Said in the thread as the run starts, not once it is stuck without it.
  trackBackgroundWork(notifyRunStartedWithoutConnection(session));
  return session;
}

/**
 * The names a run of this agent may pick its runtime by: `default`, then the
 * agent's alternatives. Empty for an agent that does not run in Agent Runtime.
 */
function agentRuntimeOptionNames(
  agent: Pick<Agent, "runtime" | "runtimeOptions">,
): string[] {
  if (!agent.runtime) return [];
  return [
    DEFAULT_AGENT_RUNTIME_OPTION_NAME,
    ...(agent.runtimeOptions ?? []).map((option) => option.name),
  ];
}

/**
 * Why a run of this agent cannot use the runtime it asked for by name, or
 * null when it can. `default` and no name both mean the agent's own runtime.
 */
export function unknownAgentRuntimeOptionReason(
  agent: Pick<Agent, "runtime" | "runtimeOptions">,
  requested: string | null | undefined,
): string | null {
  if (!requested || requested === DEFAULT_AGENT_RUNTIME_OPTION_NAME) {
    return null;
  }
  const names = agentRuntimeOptionNames(agent);
  if (names.includes(requested)) return null;
  return names.length > 0
    ? `"${requested}" is not one of this agent's runtimes: ${names.join(", ")}`
    : `"${requested}" was asked for, but this agent does not run in Agent Runtime`;
}

/**
 * The runtime an existing run works with: the one it started on, by name.
 * Null when the agent no longer runs in Agent Runtime or no longer has that
 * runtime, so a caller answers that the run cannot go on instead of acting
 * on the run with another runtime's settings.
 */
export function resolveStoredRunRuntime(
  agent: Parameters<typeof resolveAgentRuntime>[0] &
    Pick<Agent, "runtime" | "runtimeOptions">,
  optionName: string | null | undefined,
): ResolvedAgentRuntime | null {
  if (unknownAgentRuntimeOptionReason(agent, optionName)) return null;
  return resolveAgentRuntime(agent, optionName);
}

/**
 * Runtime-ready runtime for an Agent that opted into Agent Runtime. With
 * `optionName`, the alternative of that name instead of the agent's own
 * runtime. Everything else about the run (environment, namespace, egress,
 * shared secrets) stays the agent's. Throws for a name the agent does not
 * have: check it against {@link agentRuntimeOptionNames} first where the name
 * comes from a caller.
 */
export function resolveAgentRuntime(
  agent: Pick<
    Agent,
    | "id"
    | "organizationId"
    | "environmentId"
    | "runtime"
    | "runtimeSecretId"
    | "networkPolicy"
    | "runtimeNamespace"
    | "runtimeNodePool"
  > & { runtimeOptions?: AgentRuntimeOption[] | null },
  optionName?: string | null,
): ResolvedAgentRuntime | null {
  if (!agent.runtime) {
    return null;
  }
  const runtime =
    !optionName || optionName === DEFAULT_AGENT_RUNTIME_OPTION_NAME
      ? agent.runtime
      : agent.runtimeOptions?.find((option) => option.name === optionName)
          ?.runtime;
  if (!runtime) {
    throw new Error(
      `Agent ${agent.id} has no runtime option named "${optionName}"`,
    );
  }
  return {
    // An agent saved before people could choose its account runs on the
    // Claude account it always ran on.
    ...withClaudeAccountItRuns({
      runtime,
      savedBeforeChoosing: runtime.accountLock === undefined,
    }),
    image: followAgentCatalogImage({
      image: runtime.image,
      catalogImages: config.agentRuntime.catalogImages,
    }),
    accountLock:
      runtime.accountLock === undefined
        ? OWN_ACCOUNT_ONLY
        : runtime.accountLock,
    agentId: agent.id,
    organizationId: agent.organizationId,
    environmentId: agent.environmentId,
    secretId: agent.runtimeSecretId,
    agentNetworkPolicy: agent.networkPolicy ?? null,
    runtimeNamespace: agent.runtimeNamespace ?? null,
    runtimeNodePool: agent.runtimeNodePool ?? null,
  };
}

/**
 * Tear down a failed attempt's workload and close its run/workspace rows while
 * keeping the closed `agent_runs` row in place until the next attempt's
 * `AgentRunModel.create` transaction atomically replaces it (so the orphan
 * reaper never observes a working task without an `agent_runs` row).
 */
async function cleanupFailedAttemptForRetry(taskId: string): Promise<void> {
  const existingRun = await AgentRunModel.findByTaskId(taskId);
  if (!existingRun) return;
  const workspace = await AgentWorkspaceModel.findById(taskId);
  if (!existingRun.endedAt || (workspace && workspace.state !== "deleted")) {
    try {
      const backend = resolveAgentRuntimeBackendDriver(existingRun.backend);
      await backend.teardown(existingRun);
    } catch (error) {
      logger.warn(
        { error, taskId, sessionId: existingRun.id },
        "Could not tear down failed Agent Runtime attempt before retry",
      );
    }
  }
  if (workspace && workspace.state !== "deleted") {
    await AgentWorkspaceModel.transition({
      id: workspace.id,
      from: workspace.state,
      to: "deleted",
    });
  }
  if (!existingRun.endedAt) {
    await AgentRunModel.close({ id: existingRun.id });
  }
}

/**
 * Run one delegated A2A task to completion, shaped as the lifecycle's
 * `executeRun`.
 *
 * Ordering matters here. The run is started, then followed, then waited
 * on. A backend outcome rather than the log stream ends the task because an
 * output connection can stop before the workload does. Teardown runs in a
 * finally so a crash, cancellation and a clean finish all release the runtime,
 * the actor's injected credentials, and the minted virtual key.
 */
export async function runTaskInAgentRuntime(params: {
  runtime: ResolvedAgentRuntime;
  limits?: AgentRunLimits | null;
  taskId: string;
  agentId: string;
  actor: A2AActor;
  organizationId: string;
  projectId?: string | null;
  completionTarget?: AgentRunCompletionTarget;
  /** Name of the agent's runtime alternative `runtime` was resolved from. */
  runtimeOption?: string | null;
  onRuntimeSessionCreated?: RuntimeSessionCreatedCallback;
  task?: string | null;
  title?: string;
  runMode: "interactive" | "one_shot";
  modelId: string | null;
  llmApiKeyId: string | null;
  titleUserId?: string;
  resumeFromTaskId?: string;
  runtimeCrossing?: RuntimeCrossing;
  ephemeralCredentials?: Record<string, string>;
  subagentExecutionPolicy?: SubagentExecutionPolicy;
  onLaunchFailed?: () => Promise<void>;
  onTextDelta?: (delta: string) => void;
  abortSignal?: AbortSignal;
  /** What started this turn, for product analytics. */
  trigger?: AgentRunTrigger;
}): Promise<A2AExecuteResult> {
  // One product event per turn, for the attempt that got its session: a
  // retry, an OOM escalation and a failover to another agent each start a
  // new attempt for the same task.
  let runStartReported = false;
  const reportRunStarted = (
    runtime: ResolvedAgentRuntime,
    llmUsage: AgentRunLlmUsage,
  ) => {
    if (runStartReported) return;
    runStartReported = true;
    productAnalytics.capture("agent_run_started", {
      userId: params.actor.kind === "user" ? params.actor.id : null,
      properties: {
        harness: resolveAgentCatalogId(runtime) ?? "custom",
        llm_provider: llmUsage.provider,
        authentication: llmUsage.authentication,
        actor_kind: params.actor.kind,
        run_mode: params.runMode,
        is_continuation: Boolean(params.resumeFromTaskId),
        in_project: Boolean(params.projectId),
        trigger: params.trigger ?? "other",
      },
    });
  };
  const notifyLaunchFailed = async () => {
    const callback =
      params.onLaunchFailed ?? params.subagentExecutionPolicy?.onLaunchFailed;
    await callback?.().catch((error) => {
      logger.warn(
        { error, taskId: params.taskId },
        "Failed to run onLaunchFailed callback after Agent Runtime launch failure",
      );
    });
  };
  if (params.resumeFromTaskId) {
    const launchedAt = Date.now();
    let sessionLaunched = false;
    try {
      const session = await startAgentRunSession({
        ...params,
        onSessionStarted: (llmUsage) =>
          reportRunStarted(params.runtime, llmUsage),
      });
      sessionLaunched = true;
      return await followAgentRun({
        session,
        launchedAt,
        onTextDelta: params.onTextDelta,
        abortSignal: params.abortSignal,
      });
    } catch (error) {
      if (!sessionLaunched) {
        await notifyLaunchFailed();
      }
      await recordRunFailure({
        taskId: params.taskId,
        failure: error,
        abortSignal: params.abortSignal,
      });
      trackBackgroundWork(
        continueInterruptedTurn({
          taskId: params.taskId,
          failure: error,
          abortSignal: params.abortSignal,
        }),
      );
      throw error;
    }
  }

  const policy = params.subagentExecutionPolicy;
  const maxRetries = Math.max(0, Math.min(3, policy?.retries ?? 0));
  const maxOomEscalations = 2;
  const fallbackAgentIds = params.runtimeCrossing
    ? []
    : (policy?.fallbackAgentIds ?? []);
  const boundContract: { resolved: boolean; contract?: string } = {
    resolved: false,
  };

  type CandidateConfig = {
    agentId: string;
    agentName?: string;
    agentType?: AgentType;
    labels?: { key: string; value: string }[];
    runtime: ResolvedAgentRuntime;
    limits: AgentRunLimits | null | undefined;
    modelId: string | null;
    llmApiKeyId: string | null;
  };
  let remainingFallbackIds = [...fallbackAgentIds];
  let currentPlannedDispatchCount = policy?.plannedDispatchCount ?? null;
  let prefetchedFallback: CandidateConfig | null = null;
  let currentCandidate: CandidateConfig | null = {
    agentId: params.agentId,
    runtime: params.runtime,
    limits: params.limits,
    modelId: params.modelId,
    llmApiKeyId: params.llmApiKeyId,
  };

  const peekNextFallbackCandidate =
    async (): Promise<CandidateConfig | null> => {
      if (prefetchedFallback) return prefetchedFallback;
      while (remainingFallbackIds.length > 0) {
        const claimed = await subagentLoadBalancer.claimNextFallbackCandidate({
          callerAgentId: policy?.callerAgentId,
          scopeKey: policy?.scopeKey,
          remainingCandidateIds: remainingFallbackIds,
          assignedAgentIds: policy?.assignedAgentIds,
          plannedDispatchCount: currentPlannedDispatchCount,
          failedAgentId: currentCandidate?.agentId,
        });
        remainingFallbackIds = claimed.remainingCandidateIds;
        currentPlannedDispatchCount = claimed.dispatchCount;
        const fallbackAgentId = claimed.claimedAgentId;
        if (!fallbackAgentId) break;
        const nextAgent = await AgentModel.findById(fallbackAgentId);
        if (!nextAgent || nextAgent.organizationId !== params.organizationId) {
          continue;
        }
        const nextRuntime = resolveAgentRuntime(nextAgent);
        if (!nextRuntime) {
          continue;
        }
        try {
          const nextEphemeralCredentials =
            policy?.ephemeralCredentialsByAgentId?.[nextAgent.id] ??
            params.ephemeralCredentials;
          const nextCredentials = await preflightAgentRuntimeCredentials({
            runtime: nextRuntime,
            organizationId: params.organizationId,
            userId: params.actor.kind === "user" ? params.actor.id : null,
            ephemeralCredentials: nextEphemeralCredentials,
            usesClaudeSubscription: await runSetsOwnClaudeToken({
              runtime: nextRuntime,
              agent: nextAgent,
              actor: params.actor,
            }),
          });
          if (
            nextCredentials.missing.length > 0 ||
            nextCredentials.misconfigured.length > 0
          ) {
            continue;
          }
          const nextModelReady = await canLaunchAgentRuntimeModel({
            runtime: nextRuntime,
            agent: nextAgent,
            actor: params.actor,
          });
          if (!nextModelReady) {
            continue;
          }
          const tiers = await organizationAgentRuntimeTiers(
            params.organizationId,
          );
          const nextLimits = resolveAgentRunLimits({
            runtime: nextRuntime,
            requested: policy?.requestedLimits,
            tiers,
          });
          prefetchedFallback = {
            agentId: nextAgent.id,
            agentName: nextAgent.name,
            agentType: nextAgent.agentType ?? undefined,
            labels: nextAgent.labels,
            runtime: nextRuntime,
            limits: nextLimits,
            modelId: nextAgent.modelId,
            llmApiKeyId: nextAgent.llmApiKeyId,
          };
          return prefetchedFallback;
        } catch {}
      }
      return null;
    };
  let lastError: unknown;
  let hasPriorAttempt = false;
  let anySessionLaunched = false;
  // A lost pod is continued in its workspace (auto-continue.ts), which a
  // start-over retry or a failover to another Agent would throw away.
  let interrupted = false;
  // A spent run budget ends the turn: a failover would relaunch it on another
  // Agent with a fresh budget.
  let budgetExhausted = false;

  while (currentCandidate) {
    const candidateAgentId = currentCandidate.agentId;
    const currentRuntime = currentCandidate.runtime;
    let currentLimits = currentCandidate.limits;
    const currentModelId = currentCandidate.modelId;
    const currentLlmApiKeyId = currentCandidate.llmApiKeyId;

    const candidateEphemeralCredentials =
      policy?.ephemeralCredentialsByAgentId?.[candidateAgentId] ??
      params.ephemeralCredentials;

    let retryCount = 0;
    let oomEscalations = 0;

    while (true) {
      const isRetryAttempt = hasPriorAttempt;
      if (isRetryAttempt) {
        await cleanupFailedAttemptForRetry(params.taskId);
      }
      hasPriorAttempt = true;

      const resolveNextOomEscalationLimits =
        async (): Promise<AgentRunLimits | null> => {
          if (oomEscalations >= maxOomEscalations) return null;
          const tiers = await organizationAgentRuntimeTiers(
            params.organizationId,
          );
          const baseLimits =
            currentLimits ??
            resolveAgentRunLimits({ runtime: currentRuntime, tiers });
          const allowedTiers = agentRuntimeAllowedTiers(currentRuntime, tiers);
          const nextTier = baseLimits.tier
            ? nextLargerAgentRuntimeTier(allowedTiers, baseLimits.tier)
            : undefined;
          if (!nextTier) return null;
          return {
            ...baseLimits,
            tier: nextTier.name,
            workspaceGiB: tierWorkspaceGiB(nextTier),
          };
        };

      const launchedAt = Date.now();
      try {
        const session = await startAgentRunSession({
          ...params,
          agentId: candidateAgentId,
          runtime: currentRuntime,
          limits: currentLimits,
          modelId: currentModelId,
          llmApiKeyId: currentLlmApiKeyId,
          ephemeralCredentials: candidateEphemeralCredentials,
          replacePriorAttempt: isRetryAttempt,
          onSessionStarted: (llmUsage) =>
            reportRunStarted(currentRuntime, llmUsage),
          shouldSettleLaunchFailure: async (launchFailure) => {
            if (params.abortSignal?.aborted) return false;
            const classified = classifyAgentRunFailure(launchFailure);
            if (
              classified?.code === "pod.oom_killed" &&
              (await resolveNextOomEscalationLimits()) !== null
            ) {
              return false;
            }
            const willRetryCurrent =
              classified?.retriable === true && retryCount < maxRetries;
            if (willRetryCurrent) return false;
            const nextCandidate = await peekNextFallbackCandidate();
            return nextCandidate === null;
          },
          boundContract,
        });
        anySessionLaunched = true;
        return await followAgentRun({
          session,
          launchedAt,
          onTextDelta: params.onTextDelta,
          abortSignal: params.abortSignal,
        });
      } catch (error) {
        lastError = error;
        if (params.abortSignal?.aborted) {
          break;
        }

        const classified = classifyAgentRunFailure(error);

        if (continuesAfterInterruption(error)) {
          interrupted = true;
          break;
        }

        if (classified?.code === "budget.exceeded") {
          budgetExhausted = true;
          break;
        }

        // Automatic OOM tier escalation on the same subagent up to its maxTier.
        if (classified?.code === "pod.oom_killed") {
          const escalatedLimits = await resolveNextOomEscalationLimits();
          if (escalatedLimits) {
            oomEscalations += 1;
            currentLimits = escalatedLimits;
            continue;
          }
        }

        // Automatic retry on the same subagent for retriable failures.
        if (classified?.retriable === true && retryCount < maxRetries) {
          retryCount += 1;
          continue;
        }

        break;
      }
    }

    if (params.abortSignal?.aborted || interrupted || budgetExhausted) {
      break;
    }
    const nextCandidate = await peekNextFallbackCandidate();
    if (!nextCandidate) {
      break;
    }
    prefetchedFallback = null;
    currentCandidate = nextCandidate;
    await A2ATaskModel.updateAgentId(params.taskId, currentCandidate.agentId);
    if (currentCandidate.agentName) {
      const teams = await AgentTeamModel.getTeamLabelInfoForAgent(
        currentCandidate.agentId,
      );
      updateActiveChatSpanAgent({
        agentId: currentCandidate.agentId,
        agentName: currentCandidate.agentName,
        agentType: currentCandidate.agentType,
        labels: currentCandidate.labels,
        teams,
      });
    }
  }

  if (!anySessionLaunched) {
    await notifyLaunchFailed();
  }
  await recordRunFailure({
    taskId: params.taskId,
    failure: lastError,
    abortSignal: params.abortSignal,
  });
  if (interrupted)
    trackBackgroundWork(
      continueInterruptedTurn({
        taskId: params.taskId,
        failure: lastError,
        abortSignal: params.abortSignal,
      }),
    );
  throw lastError;
}

/**
 * Re-attach the durable A2A lifecycle to a run that survived a control
 * plane restart. Its original backend owns the work; this process resumes output capture,
 * heartbeats and terminal settlement without launching a second workload.
 */
export async function resumeAgentRun(params: {
  session: AgentRunRecord;
  onTextDelta?: (delta: string) => void;
  abortSignal?: AbortSignal;
}): Promise<A2AExecuteResult> {
  try {
    return await followAgentRun({
      session: params.session,
      onTextDelta: params.onTextDelta,
      abortSignal: params.abortSignal,
    });
  } catch (error) {
    await recordRunFailure({
      taskId: params.session.taskId,
      failure: error,
      abortSignal: params.abortSignal,
    });
    trackBackgroundWork(
      continueInterruptedTurn({
        taskId: params.session.taskId,
        failure: error,
        abortSignal: params.abortSignal,
      }),
    );
    throw error;
  }
}

/** Clean up a session whose task settled while no backend owned its run. */
export async function cleanupAgentRun(
  session: AgentRunRecord,
  options?: { requireTranscript?: boolean },
): Promise<void> {
  const backend = resolveAgentRuntimeBackendDriver(session.backend);
  const workspace = await AgentWorkspaceModel.findByWorkloadName(
    session.workloadName,
  );
  const task = await A2ATaskModel.findById(session.taskId);
  // Stop first: the supervisor publishes the final transcript before acknowledging
  // cancellation. Never stop a newer turn that already claimed this workspace.
  let suspended = false;
  const stopped =
    workspace?.activeTaskId === session.taskId &&
    (task?.state === "TASK_STATE_CANCELED" ||
      task?.state === "TASK_STATE_FAILED");
  if (stopped) {
    suspended =
      (await backend.stopRun(session).catch((error) => {
        if (!isK8sNotFoundError(error)) throw error;
        return undefined;
      })) === "suspended";
  }
  const output = new AgentRuntimeOutputCapture({
    backend,
    session,
    throwOnSnapshotError:
      options?.requireTranscript || workspace?.state === "deleting",
  });
  const stopCapture = new AbortController();
  const capture = output.follow(stopCapture.signal);
  await Promise.race([capture, delayMs(LOG_DRAIN_GRACE_MS)]);
  stopCapture.abort();
  await output
    .recoverSnapshot(AbortSignal.timeout(OUTPUT_SNAPSHOT_TIMEOUT_MS))
    .catch((error) => {
      // The workspace and its retained volume are already gone. There is no
      // transcript left to recover, so close the run and clear its credentials.
      if (!isK8sNotFoundError(error)) throw error;
    });
  await persistTranscript({
    session,
    output,
    required: options?.requireTranscript || workspace?.state === "deleting",
  });
  if (stopped && !suspended && workspace?.state !== "deleting")
    suspended = await suspendStoppedRun({ backend, session });
  await backend.releaseRun(session, {
    retainInteractiveSession:
      !options?.requireTranscript &&
      task?.state === "TASK_STATE_COMPLETED" &&
      ["active", "idle"].includes(workspace?.state ?? ""),
  });
  await AgentWorkspaceModel.release({
    workloadName: session.workloadName,
    taskId: session.taskId,
    suspended,
  });
  await AgentRunModel.close({
    id: session.id,
    logs: output.retainedLogs || undefined,
  });
}

async function followAgentRun(params: {
  session: AgentRunRecord;
  launchedAt?: number;
  onTextDelta?: (delta: string) => void;
  abortSignal?: AbortSignal;
}): Promise<A2AExecuteResult> {
  const backend = resolveAgentRuntimeBackendDriver(params.session.backend);
  const { session } = params;
  const output = new AgentRuntimeOutputCapture({
    backend,
    session,
    onTextDelta: params.onTextDelta,
  });
  let outcome: "succeeded" | "failed" | "aborted" = "failed";

  try {
    if (params.launchedAt === undefined) {
      const inputs = await AgentRunInputModel.findByTaskId(session.taskId);
      await retryReadoption({
        session,
        abortSignal: params.abortSignal,
        step: async () => {
          await backend.recoverRun(session);
          await backend.stageInputs({ session, inputs });
        },
      });
    }
    await backend.waitUntilRunning({
      session,
      abortSignal: params.abortSignal,
    });
    // Measured from the launch call rather than from the session row, so the
    // number answers "how long until this could do work" — image pull and
    // scheduling included, which is where the time actually goes.
    if (params.launchedAt !== undefined) {
      reportAgentRuntimeProvisioned((Date.now() - params.launchedAt) / 1000);
    }
    reportAgentRuntimeStarted();

    // Logs are followed on their own promise: the backend outcome ends the
    // run, and a stream that dies early (runtime replaced, connection dropped)
    // must not be mistaken for the task finishing.
    const stopStreaming = new AbortController();
    const streaming = output.follow(
      params.abortSignal
        ? AbortSignal.any([params.abortSignal, stopStreaming.signal])
        : stopStreaming.signal,
    );

    // An agent that hangs writes no result and keeps its pod healthy, so the
    // wait below would last until the run's maximum duration.
    const stallWatch = watchForStalledTurn({
      taskId: session.taskId,
      timeoutMinutes: config.agentRuntime.stallTimeoutMinutes,
      lastModelActivityAt: () =>
        AgentRunModel.findLastModelActivityAt(session.taskId),
      lastTerminalActivityAt: () => backend.getLastWorkspaceActivity(session),
    });
    const completion = await backend
      .waitForCompletion({
        session,
        abortSignal: params.abortSignal
          ? AbortSignal.any([params.abortSignal, stallWatch.signal])
          : stallWatch.signal,
      })
      .finally(() => stallWatch.stop());
    const stalledMinutes = stallWatch.stalledMinutes();
    // A result that arrived as the watch fired stands; so does the caller's
    // own stop. Thrown before the outcome is taken, so teardown below stops
    // the pod and keeps its files as for any failed turn.
    if (
      stalledMinutes !== null &&
      completion.outcome === "aborted" &&
      !params.abortSignal?.aborted
    ) {
      stopStreaming.abort();
      throw tagAgentRunFailure(
        new ApiError(504, stalledTurnReason(stalledMinutes)),
        agentRunFailure("turn.stalled"),
      );
    }
    outcome = completion.outcome;

    // Give the tail of the log a moment to arrive before settling: the last
    // write and the backend's outcome race, and dropping it would truncate
    // the answer at exactly the point the reader cares about.
    await Promise.race([streaming, delayMs(LOG_DRAIN_GRACE_MS)]);
    stopStreaming.abort();

    await output.recoverSnapshot(
      AbortSignal.timeout(OUTPUT_SNAPSHOT_TIMEOUT_MS),
    );

    const text = extractFinalAnswer(output.transcript);

    if (completion.outcome === "failed") {
      // Read the spend cap before teardown revokes the run's virtual key. A
      // client exits with its own provider error when the proxy refuses it
      // ("the model provider did not answer"), which would send the reader
      // after credentials and networking instead of the budget. A spent run
      // fails as `budget.exceeded` whatever ended it: that code is not
      // retried, so no OOM escalation or retry starts the turn again with a
      // fresh budget. The failure's own report (an output limit, a refusal,
      // an OOM kill) follows the budget, so neither hides the other.
      const exhaustedBudgetUsd = await exhaustedRunBudget(session);
      if (exhaustedBudgetUsd !== null) {
        throw tagAgentRunFailure(
          new ApiError(
            502,
            exhaustedBudgetReason({
              limitUsd: exhaustedBudgetUsd,
              runReason: completion.reason,
            }),
          ),
          agentRunFailure("budget.exceeded"),
        );
      }
      // The model provider refused the run's last request because the API
      // key or the subscription behind it has no usage left: the same Agent
      // fails again until it refills, so a pool moves to the next one at
      // once. Read from what the proxy recorded, whatever the harness said.
      if (await exhaustedProviderQuota(session)) {
        throw tagAgentRunFailure(
          new ApiError(
            502,
            exhaustedQuotaReason({ runReason: completion.reason }),
          ),
          agentRunFailure("provider.quota_exhausted"),
        );
      }
      throw tagAgentRunFailure(
        new ApiError(
          502,
          completion.reason ??
            "The Agent Runtime run exited without completing",
        ),
        completion.failure ?? agentRunFailure("turn.exit_status"),
      );
    }

    return {
      messageId: randomUUID(),
      text,
      // An aborted run still returns what it produced; the lifecycle above
      // records the cancellation, so reporting "stop" here would overwrite a
      // more specific outcome with a less specific one.
      finishReason: completion.outcome === "aborted" ? "abort" : "stop",
      responseUiMessage: {
        id: randomUUID(),
        role: "assistant",
        parts: [{ type: "text", text }],
      },
    };
  } finally {
    // The metric's label vocabulary predates this path and dashboards key on
    // it, so the run's outcome is mapped onto it rather than widened.
    reportAgentRuntimeTerminated(
      outcome === "succeeded"
        ? "completed"
        : outcome === "aborted"
          ? "stopped_by_user"
          : "failed",
    );
    let cleanupSucceeded = true;
    let suspended = false;
    await (async () => {
      if (outcome !== "succeeded" || params.abortSignal?.aborted) {
        suspended = (await backend.stopRun(session)) === "suspended";
        await output.recoverSnapshot(
          AbortSignal.timeout(OUTPUT_SNAPSHOT_TIMEOUT_MS),
        );
      }
      await backend.releaseRun(session, {
        retainInteractiveSession: outcome === "succeeded",
      });
    })().catch((error) => {
      cleanupSucceeded = false;
      logger.warn(
        { error, sessionId: session.id, taskId: session.taskId },
        "Agent Runtime run teardown did not complete",
      );
    });
    await persistTranscript({ session, output });
    const workspace = await AgentWorkspaceModel.findByWorkloadName(
      session.workloadName,
    );
    // Expiry owns strict final capture. Do not let this best-effort follower
    // close the run and make the reaper skip a failed transcript recovery.
    if (workspace?.state === "deleting") cleanupSucceeded = false;
    if (
      cleanupSucceeded &&
      !suspended &&
      (outcome !== "succeeded" || params.abortSignal?.aborted)
    ) {
      suspended = await suspendStoppedRun({ backend, session });
    }
    // Keep failed cleanup open so terminal reconciliation can retry it.
    if (cleanupSucceeded)
      await AgentRunModel.close({
        id: session.id,
        logs: output.retainedLogs,
      }).catch((error) => {
        logger.warn(
          { error, sessionId: session.id, taskId: session.taskId },
          "Could not mark the Agent run as ended",
        );
      });
    if (cleanupSucceeded) {
      await AgentWorkspaceModel.release({
        workloadName: session.workloadName,
        taskId: session.taskId,
        suspended,
      });
    }
  }
}

/**
 * Reach a run that kept working while no control plane owned it. A command that
 * times out or loses its connection says nothing about that run, so failing it
 * here would discard hours of work: try again until the cluster answers. Both
 * steps are safe to repeat, since the pod's own marker files record what is
 * already done. A refusal the platform itself raised (an expired workspace, an
 * interrupted turn) is final.
 */
async function retryReadoption(params: {
  session: AgentRunRecord;
  abortSignal?: AbortSignal;
  step: () => Promise<void>;
}): Promise<void> {
  const deadline = Date.now() + READOPTION_RETRY_BUDGET_MS;
  let retryDelayMs = READOPTION_RETRY_BASE_DELAY_MS;
  for (;;) {
    try {
      return await params.step();
    } catch (error) {
      if (
        error instanceof ApiError ||
        !isTransientObservationError(error) ||
        params.abortSignal?.aborted ||
        Date.now() + retryDelayMs > deadline
      )
        throw error;
      logger.warn(
        {
          error,
          sessionId: params.session.id,
          taskId: params.session.taskId,
          retryDelayMs,
        },
        "Could not reach a re-adopted Agent Runtime run; retrying",
      );
      await delayMs(retryDelayMs, params.abortSignal);
      if (params.abortSignal?.aborted) throw error;
      retryDelayMs = Math.min(retryDelayMs * 2, READOPTION_RETRY_MAX_DELAY_MS);
    }
  }
}

/**
 * Stop the pod of a run whose turn failed or was stopped, after its
 * transcript is saved. Nothing runs in it any more, yet until the idle stop
 * it keeps the run's CPU and memory reserved, and the next run can find no
 * node with room. The workspace volume stays: continuing the run starts a
 * pod on it again.
 */
async function suspendStoppedRun(params: {
  backend: AgentRuntimeBackendDriver;
  session: AgentRunRecord;
}): Promise<boolean> {
  try {
    await params.backend.suspendWorkspace(params.session);
    return true;
  } catch (error) {
    logger.warn(
      { error, sessionId: params.session.id, taskId: params.session.taskId },
      "Could not stop the pod of a failed or stopped Agent run; the idle stop will",
    );
    return false;
  }
}

async function persistTranscript(params: {
  session: AgentRunRecord;
  output: AgentRuntimeOutputCapture;
  required?: boolean;
}): Promise<void> {
  // A later reconciliation may find the workspace already suspended or gone.
  // No recovered bytes is not evidence that the prior transcript was empty.
  if (
    params.output.observedTranscriptBytes === 0 &&
    !params.output.readableTranscript
  )
    return;
  await agentRunTranscriptStore
    .persist({
      runId: params.session.id,
      transcript: params.output.completeTranscript,
      observedBytes: params.output.observedTranscriptBytes,
      readableTranscript: params.output.readableTranscript,
    })
    .catch((error) => {
      if (params.required) throw error;
      logger.warn(
        {
          error,
          sessionId: params.session.id,
          taskId: params.session.taskId,
        },
        "Could not retain the complete Agent run transcript",
      );
    });
}

/**
 * The launch error becomes the run's failure reason. A raw Kubernetes client
 * error dumps status, body and every response header; keep only what an
 * administrator can act on.
 */
function describeLaunchFailure(error: unknown): unknown {
  const summary = describeK8sApiError(error);
  if (!summary) return error;
  const transient = isTransientK8sApiError(error);
  const message = transient
    ? `Agent Runtime could not start the run because the Kubernetes API was overloaded or unavailable (${summary}). Start the run again in a minute.`
    : `Agent Runtime could not start the run. ${summary}.`;
  return tagAgentRunFailure(
    new Error(message, { cause: error }),
    transient ? "launch.kubernetes_unavailable" : "launch.kubernetes_rejected",
  );
}

async function recordLaunchFailure(params: {
  taskId: string;
  failure: unknown;
}): Promise<void> {
  try {
    const task = await A2ATaskModel.findById(params.taskId);
    if (!task) return;
    await settleFailedA2ATask({
      taskId: task.id,
      contextId: task.contextId,
      statusReason:
        params.failure instanceof Error
          ? params.failure.message
          : String(params.failure),
      // Classified here, not on the error: the launch loop must not retry it.
      failure: isTransientCrossingRefusal(params.failure)
        ? agentRunFailure("launch.guardrails_unavailable")
        : classifyAgentRunFailure(params.failure),
    });
  } catch (error) {
    // The run lifecycle settles the task from the rethrown error as well.
    logger.warn(
      { error, taskId: params.taskId },
      "Could not record an Agent Runtime run failure",
    );
  }
}

/**
 * Settle a runtime task with its classified failure before the generic A2A
 * lifecycle records the same reason without one. A no-op when the task is
 * already terminal (an earlier launch settlement or a cancellation won), and
 * skipped on abort: the lifecycle records that as a cancellation.
 */
async function recordRunFailure(params: {
  taskId: string;
  failure: unknown;
  abortSignal?: AbortSignal;
}): Promise<void> {
  if (params.abortSignal?.aborted) return;
  await recordLaunchFailure({ taskId: params.taskId, failure: params.failure });
}

/**
 * The run's `maxCostUsd` cap in dollars when its virtual key spent all of
 * it, else `null`.
 */
async function exhaustedRunBudget(
  session: AgentRunRecord,
): Promise<number | null> {
  if (!session.virtualApiKeyId) return null;
  try {
    const cap = (
      await LimitModel.findSpendCaps({
        entityType: "virtual_key",
        entityIds: [session.virtualApiKeyId],
      })
    ).get(session.virtualApiKeyId);
    return cap !== undefined && cap.currentUsage >= cap.limitValue
      ? cap.limitValue
      : null;
  } catch (error) {
    logger.warn(
      { error, taskId: session.taskId },
      "Could not read the Agent run spend cap",
    );
    return null;
  }
}

/**
 * Whether the latest request the run's virtual key made was refused by the
 * model provider because the key's credit or spend limit, or the
 * subscription's plan usage, is used up. The proxy records that refusal on
 * the request's log row (`poolFailoverReason` names it `credit_exhausted`);
 * a request-rate limit is recorded as `rate_limited` and stays retriable.
 */
async function exhaustedProviderQuota(
  session: AgentRunRecord,
): Promise<boolean> {
  if (!session.virtualApiKeyId) return false;
  try {
    const reason = await InteractionModel.findLatestFailureReasonForVirtualKey({
      virtualKeyId: session.virtualApiKeyId,
      since: new Date(
        Math.max(
          session.startedAt.getTime() - QUOTA_LOOKBACK_SLACK_MS,
          Date.now() - QUOTA_LOOKBACK_WINDOW_MS,
        ),
      ),
    });
    return reason?.startsWith(CREDIT_EXHAUSTED_REASON) ?? false;
  } catch (error) {
    logger.warn(
      { error, taskId: session.taskId },
      "Could not read the Agent run's last provider refusal",
    );
    return false;
  }
}

function exhaustedQuotaReason(params: { runReason: string | undefined }) {
  const quota =
    "The model provider's API key or subscription has no usage left, so the run cannot make more model calls. It works again once the provider's credit, spend limit or plan usage refills, or with another account.";
  const runReason = params.runReason?.trim();
  return runReason ? `${quota} The run also reported: ${runReason}` : quota;
}

/** How the proxy names a provider refusal for a key or plan with no usage left. */
const CREDIT_EXHAUSTED_REASON = "credit_exhausted";
/** The run's key exists only from its launch; a minute covers clock drift. */
const QUOTA_LOOKBACK_SLACK_MS = 60_000;
/**
 * The refused request is among the run's last ones; a short window keeps the
 * unindexed key filter from walking a long turn's whole request log.
 */
const QUOTA_LOOKBACK_WINDOW_MS = 30 * 60_000;

function exhaustedBudgetReason(params: {
  limitUsd: number;
  runReason: string | undefined;
}): string {
  const budget = `The run used its whole metered LLM budget of $${params.limitUsd} for this turn, so it cannot make more model calls. Each new turn gets a new budget of this size; start a new run for a larger one.`;
  const runReason = params.runReason?.trim();
  return runReason ? `${budget} The run also reported: ${runReason}` : budget;
}

function delayMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    }
    signal?.addEventListener("abort", finish, { once: true });
  });
}

/**
 * Fence a maintained image writes its final answer between when the agent
 * ran under a full-screen TUI. The pane transcript is then a screen
 * recording — cursor moves, redraws, box glyphs — and joining it produces
 * an unreadable "answer". A runtime that renders a TUI prints the fence and
 * the answer once, after the session ends, so the reader gets prose.
 *
 * Absent (every one-shot runtime, and any image that predates this), the
 * whole transcript is the answer, exactly as before.
 */
const FINAL_ANSWER_FENCE = "===ARCHESTRA-FINAL-ANSWER===";
const FINAL_ANSWER_END_FENCE = "===ARCHESTRA-FINAL-ANSWER-END===";

/**
 * Take what a runtime fenced as its final answer, else the whole transcript.
 * The LAST fence wins: a TUI can scroll an earlier one back into view, and
 * the runtime prints the real one after the session is over.
 */
/** @public — exercised through pod-run.test.ts */
export function extractFinalAnswer(transcript: string): string {
  const start = transcript.lastIndexOf(FINAL_ANSWER_FENCE);
  if (start === -1) return transcript;
  const answerStart = start + FINAL_ANSWER_FENCE.length;
  const end = transcript.indexOf(FINAL_ANSWER_END_FENCE, answerStart);
  const answer = transcript.slice(answerStart, end === -1 ? undefined : end);
  // A fence with nothing after it means the runtime died mid-write; the
  // transcript is worth more than an empty string.
  return answer.trim() === "" ? transcript : answer.replace(/^\r?\n/, "");
}

const LOG_DRAIN_GRACE_MS = 2_000;
// Long enough for a node or API server under load to answer again.
const READOPTION_RETRY_BUDGET_MS = 10 * 60_000;
const READOPTION_RETRY_BASE_DELAY_MS = 1_000;
const READOPTION_RETRY_MAX_DELAY_MS = 30_000;
// A retained PVC may need attachment to a temporary recovery Pod first.
const OUTPUT_SNAPSHOT_TIMEOUT_MS = 120_000;

type RuntimeSessionCreatedCallback = (session: {
  taskId: string;
  workspaceId: string;
}) => Promise<void>;

async function notifyRuntimeSessionCreated(
  params: {
    taskId: string;
    onRuntimeSessionCreated?: RuntimeSessionCreatedCallback;
  },
  workspaceId: string,
): Promise<void> {
  try {
    await params.onRuntimeSessionCreated?.({
      taskId: params.taskId,
      workspaceId,
    });
  } catch (error) {
    logger.warn(
      { error, taskId: params.taskId },
      "Could not announce the Agent Runtime session",
    );
  }
}

/** The limits with the run's workspace size, or without one when it is unknown. */
function withWorkspaceSize(params: {
  limits: AgentRunLimits;
  workspaceGiB: number | undefined;
}): AgentRunLimits {
  const { workspaceGiB: _recorded, ...rest } = params.limits;
  return params.workspaceGiB === undefined
    ? rest
    : { ...rest, workspaceGiB: params.workspaceGiB };
}
