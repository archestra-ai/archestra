import path from "node:path";
import type { Writable } from "node:stream";
import {
  AGENT_CATALOG_NAMES,
  type AgentCatalogId,
  APPA_SESSION_HEADER,
  agentCatalogIdForCommand,
  agentCatalogRunsOn,
  CLAUDE_CODE_CUSTOM_HEADERS_ENV_KEY,
  RUN_ID_HEADER,
  SESSION_ID_HEADER,
} from "@archestra/shared";
import config from "@/config";
import { isK8sConfigured } from "@/k8s/shared";
import { AgentRunInputModel, AgentRunModel } from "@/models";
import {
  type AgentBridgeAgentRun,
  AgentBridgeError,
  type AgentBridgeHostView,
  agentBridge,
} from "@/services/agent-bridge";
import type {
  AgentRunInput,
  AgentRunRecord,
  AgentRunStartupProgress,
  AgentRuntimeSteerMode,
} from "@/types";
import { ApiError } from "@/types";
import { agentRunFailure, tagAgentRunFailure } from "../run-failure";
import { revokeAgentRunCredentials, withAgentRunLease } from "../run-ownership";
import {
  AGENT_RUNTIME_DIR,
  AGENT_RUNTIME_SYSTEM_PROMPT_ENV,
  RUNTIME_BINDING_ENV,
  RUNTIME_BINDING_HEADER,
} from "../runtime-contract";
import { ComputerRunOutput } from "./computer-output";
import type {
  AgentRunCompletion,
  AgentRunLaunchSpec,
  AgentRunPlacement,
  AgentRunSurroundings,
  AgentRuntimeBackendDriver,
} from "./types";

/**
 * Runs Agents on the computers of the people who start them, with the
 * harnesses installed there. It is for a deployment without a cluster, such
 * as Archestra in plain Docker.
 *
 * The runtime scope is a computer: the id of its agent bridge host
 * (`services/agent-bridge`). A run goes to a computer of the person it acts
 * as, and only if that person started its host program with `--agent-runs`.
 * The host decides which programs run and what they may do; this sends it
 * the Agent's instructions, addresses and run-scoped credentials.
 *
 * A turn is one harness process. Its folder and its harness session stay on
 * the computer, so a follow-up is a new process that resumes the session.
 *
 * What only the platform's own container can promise is refused, not
 * ignored: a network policy, privileged mode, an image of one's own.
 */
class ComputerAgentRuntimeBackendDriver implements AgentRuntimeBackendDriver {
  readonly name = "computer" as const;

  get isEnabled(): boolean {
    // A cluster isolates runs, so a deployment that has one uses it.
    return !isK8sConfigured() && Boolean(config.auth.secret);
  }

  resolveRuntimeScope(params: { run?: AgentRunPlacement }): string {
    return params.run ? chooseComputer(params.run).id : NO_COMPUTER;
  }

  describeRuntimeScope(runtimeScope: string): AgentRunSurroundings {
    return {
      // The address the computer itself connected to: localhost here and
      // localhost there are the same only in the simplest installation.
      platformBaseUrl:
        findComputer(runtimeScope)?.url ?? config.agentRuntime.platformBaseUrl,
      prompt:
        "You work on the computer of the person who started this run, in a folder made for it. " +
        "Files in the current folder persist across this conversation's turns. " +
        "Keep your work inside it, and leave the rest of the computer as it is.",
      inputPath: relativeInputPath,
    };
  }

  async assertReady(): Promise<void> {
    if (this.isEnabled) return;
    throw new ApiError(
      503,
      "This deployment runs Agents on its Kubernetes cluster, not on people's computers",
    );
  }

  async launch(spec: AgentRunLaunchSpec): Promise<void> {
    const session = await AgentRunModel.findByTaskId(spec.taskId);
    if (!session) throw new ApiError(404, "Run not found");
    await this.startTurn({ session, spec, resume: false });
  }

  async continueRun(params: {
    session: AgentRunRecord;
    spec: AgentRunLaunchSpec;
  }): Promise<void> {
    await this.startTurn({ ...params, resume: true });
  }

  async recoverRun(session: AgentRunRecord): Promise<void> {
    agentBridge.adoptAgentRun(bridgeRun(session));
  }

  async stopRun(session: AgentRunRecord): Promise<"suspended"> {
    // First, for it also ends a harness on a computer that is away.
    await revokeAgentRunCredentials(session);
    agentBridge.adoptAgentRun(bridgeRun(session));
    await asRunError(() =>
      agentBridge.stopRun({ ...bridgeRun(session), evenIfAway: true }),
    );
    return "suspended";
  }

  async releaseRun(session: AgentRunRecord): Promise<void> {
    await revokeAgentRunCredentials(session);
    agentBridge.forgetRun(bridgeRun(session));
  }

  async teardown(session: AgentRunRecord): Promise<void> {
    await this.stopRun(session);
    agentBridge.forgetRun(bridgeRun(session));
  }

  async hasRetainedTerminal(): Promise<boolean> {
    return false;
  }

  async getWorkspaceConnection(): Promise<null> {
    return null;
  }

  // Between turns nothing runs on the computer, so there is nothing to
  // suspend or wake.
  async suspendWorkspace(): Promise<void> {}
  async resumeWorkspace(): Promise<void> {}

  async getLastWorkspaceActivity(): Promise<Date | null> {
    return null;
  }

  /** The files are the person's, on their disk: only they delete them. */
  async deleteWorkspace(): Promise<void> {}

  /** Inputs travel with the launch, so none is missing when the turn starts. */
  async stageInputs(): Promise<void> {}

  /** A launch returns once the harness runs. */
  async waitUntilRunning(): Promise<void> {}

  async getStartupProgress(
    session: Pick<AgentRunRecord, "runtimeScope">,
  ): Promise<AgentRunStartupProgress> {
    const computer = findComputer(session.runtimeScope);
    return {
      phase: computer ? "starting" : "queued",
      message: computer
        ? `Starting on ${computer.name}`
        : "Waiting for the computer to connect",
      detail: null,
      resourceName: computer?.name ?? null,
    };
  }

  async streamOutput(params: {
    session: AgentRunRecord;
    destination: Writable;
    abortSignal?: AbortSignal;
  }): Promise<void> {
    await writeOutput({ ...params, follow: true });
  }

  async snapshotOutput(params: {
    session: AgentRunRecord;
    destination: Writable;
    abortSignal?: AbortSignal;
  }): Promise<void> {
    await writeOutput({ ...params, follow: false });
  }

  async steer(params: {
    session: AgentRunRecord;
    steerMode: AgentRuntimeSteerMode;
    message: string;
  }): Promise<void> {
    await asRunError(() =>
      agentBridge.sendInput({
        ...bridgeRun(params.session),
        text: params.message,
      }),
    );
  }

  async waitForCompletion(params: {
    session: AgentRunRecord;
    abortSignal?: AbortSignal;
  }): Promise<AgentRunCompletion> {
    const { session, abortSignal } = params;
    while (!abortSignal?.aborted) {
      const run = readRun(session);
      if (!run) {
        return {
          outcome: "failed",
          reason: "The run is no longer known to this deployment",
          failure: agentRunFailure("turn.interrupted"),
        };
      }
      if (run.endedAt) return describeCompletion(run);
      await nextChange(session, abortSignal);
    }
    return { outcome: "aborted" };
  }

  async withSessionLease(
    session: AgentRunRecord,
    operation: () => Promise<void>,
  ): Promise<boolean> {
    return withAgentRunLease(session, operation);
  }

  private async startTurn(params: {
    session: AgentRunRecord;
    spec: AgentRunLaunchSpec;
    resume: boolean;
  }): Promise<void> {
    const { session, spec, resume } = params;
    const harness = supportedHarness(spec.command);
    assertCanBeHonoured(spec);
    const prompt = spec.secretEnv.ARCHESTRA_AGENT_RUNTIME_TASK;
    if (!prompt?.trim()) {
      throw new ApiError(
        409,
        "A run on a person's computer starts with a message. Send one to continue it.",
      );
    }
    const inputs = await AgentRunInputModel.findByTaskId(spec.taskId);
    await asRunError(() =>
      agentBridge.launchAgentRun({
        ...bridgeRun(session),
        harness,
        prompt,
        model: spec.env.ARCHESTRA_AGENT_RUNTIME_NATIVE_MODEL,
        agentRun: {
          folder: spec.frozenName,
          resume,
          id: spec.env.ARCHESTRA_AGENT_RUNTIME_RUN_ID,
          url: spec.env.ARCHESTRA_AGENT_RUNTIME_RUN_URL,
          systemPrompt: spec.secretEnv[AGENT_RUNTIME_SYSTEM_PROMPT_ENV] ?? "",
          llm: describeLlm({ harness, spec }),
          mcp: {
            url: spec.env.ARCHESTRA_MCP_GATEWAY_URL,
            headers: {
              Authorization: `Bearer ${spec.secretEnv.ARCHESTRA_MCP_GATEWAY_TOKEN}`,
              ...identityHeaders(spec),
            },
          },
          declareAllTools: spec.env.ARCHESTRA_AGENT_RUNTIME_OPENAPPA === "1",
          env: Object.fromEntries(
            (spec.agentEnvKeys ?? []).map((key) => [
              key,
              spec.secretEnv[key] ?? spec.env[key] ?? "",
            ]),
          ),
          files: toFiles(inputs),
        },
      }),
    );
  }
}

export const computerAgentRuntimeBackendDriver =
  new ComputerAgentRuntimeBackendDriver();

// ===================== internals =====================

type BridgeRun = NonNullable<ReturnType<typeof readRun>>;

/** The scope of an Agent that has no run yet, and so no computer. */
const NO_COMPUTER = "";

/** All of a turn's attached files go to the computer in one frame. */
const MAX_INPUT_BYTES = 32 * 1024 * 1024;

/** Output is read at most this often, however fast it comes. */
const OUTPUT_INTERVAL_MS = 100;

function chooseComputer(run: AgentRunPlacement): AgentBridgeHostView {
  if (run.actor.kind !== "user") {
    throw tagAgentRunFailure(
      new ApiError(
        409,
        "This deployment runs Agents on the computers of the people who start them, so a run needs a person. A service account or a team has no computer.",
      ),
      "launch.misconfigured",
    );
  }
  const harness = supportedHarness(run.command);
  const name = AGENT_CATALOG_NAMES[harness];
  const mine = agentBridge
    .listHosts(run.actor.id)
    .filter((host) => host.organizationId === run.organizationId);
  if (run.priorScope) {
    const computer = mine.find((host) => host.id === run.priorScope);
    if (computer) return computer;
    throw unavailable(
      "The computer this run works on is not connected. Start the agent bridge there, then send the message again.",
    );
  }
  const willing = mine.filter((host) => host.agentRuns);
  const [computer] = willing
    .filter((host) =>
      host.harnesses.some(
        (entry) => entry.name === harness && entry.available && entry.agentRuns,
      ),
    )
    .sort((a, b) => b.connectedAt.localeCompare(a.connectedAt));
  if (computer) return computer;
  if (mine.length === 0) {
    throw unavailable(
      `Agents run on your own computer here, and none is connected. Connect one at ${config.frontendBaseUrl}/agent-bridge, then start the run again.`,
    );
  }
  if (willing.length === 0) {
    throw unavailable(
      `${listNames(mine)} is connected but does not take Agent runs. Start its agent bridge again with --agent-runs <folder>.`,
    );
  }
  throw unavailable(`${name} is not installed on ${listNames(willing)}.`);
}

function supportedHarness(command: string[] | null): AgentCatalogId {
  const id = agentCatalogIdForCommand(command?.[0]);
  if (id && agentCatalogRunsOn(id, "computer")) return id;
  throw tagAgentRunFailure(
    new ApiError(
      409,
      `${id ? AGENT_CATALOG_NAMES[id] : "A custom image"} cannot run on a person's computer. Claude Code and Codex can.`,
    ),
    "launch.misconfigured",
  );
}

/** Running anyway would make the Agent's own settings a lie. */
function assertCanBeHonoured(spec: AgentRunLaunchSpec): void {
  const { policy } = spec.effectiveNetworkPolicy;
  if (policy && policy.egressMode !== "unrestricted") {
    throw new ApiError(
      409,
      "This Agent has a network policy, and nothing on a person's computer enforces it. Remove the policy, or run the Agent on a deployment with a Kubernetes cluster.",
    );
  }
  if (spec.privileged) {
    throw new ApiError(
      409,
      "A privileged Agent needs a container of its own, so it cannot run on a person's computer",
    );
  }
}

function describeLlm(params: {
  harness: AgentCatalogId;
  spec: AgentRunLaunchSpec;
}): AgentBridgeAgentRun["llm"] {
  const { env, secretEnv } = params.spec;
  const apiKey = secretEnv.ARCHESTRA_VIRTUAL_KEY ?? "";
  if (params.harness === "codex") {
    return {
      auth: "key",
      baseUrl: env.OPENAI_BASE_URL,
      apiKey,
      headers: identityHeaders(params.spec),
    };
  }
  const headers = {
    ...parseHeaders(secretEnv[CLAUDE_CODE_CUSTOM_HEADERS_ENV_KEY] ?? ""),
    ...identityHeaders(params.spec),
  };
  if (env.CLAUDE_CODE_USE_BEDROCK === "1") {
    return {
      auth: "bedrock",
      baseUrl: env.ANTHROPIC_BEDROCK_BASE_URL,
      apiKey,
      region: env.AWS_REGION,
      headers,
    };
  }
  return {
    auth:
      env.ARCHESTRA_AGENT_RUNTIME_CLAUDE_AUTH === "subscription"
        ? "claude_subscription"
        : "key",
    baseUrl: env.ANTHROPIC_BASE_URL,
    apiKey,
    headers,
  };
}

/** The headers a maintained image sends on every request; see its README. */
function identityHeaders(spec: AgentRunLaunchSpec): Record<string, string> {
  const binding = spec.secretEnv[RUNTIME_BINDING_ENV];
  return {
    [RUN_ID_HEADER]: spec.taskId,
    [SESSION_ID_HEADER]: spec.frozenName,
    [APPA_SESSION_HEADER]: spec.frozenName,
    ...(binding ? { [RUNTIME_BINDING_HEADER]: binding } : {}),
  };
}

function parseHeaders(lines: string): Record<string, string> {
  return Object.fromEntries(
    lines
      .split("\n")
      .filter((line) => line.includes(":"))
      .map((line) => {
        const colon = line.indexOf(":");
        return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
      }),
  );
}

function toFiles(inputs: AgentRunInput[]): AgentBridgeAgentRun["files"] {
  const bytes = inputs.reduce((total, input) => total + input.fileSize, 0);
  if (bytes > MAX_INPUT_BYTES) {
    throw new ApiError(
      413,
      `The attached files are too large for a run on a person's computer: ${MAX_INPUT_BYTES / 1024 / 1024} MB in all is the most it takes`,
    );
  }
  return inputs.map((input) => ({
    path: relativeInputPath(input.runtimePath),
    contentBase64: Buffer.from(input.fileData).toString("base64"),
  }));
}

function relativeInputPath(runtimePath: string): string {
  return path.posix.relative(AGENT_RUNTIME_DIR, runtimePath);
}

/** The bridge knows a turn by its run record: each attempt has its own. */
function bridgeRun(
  session: Pick<AgentRunRecord, "id" | "actorId" | "runtimeScope">,
) {
  return {
    userId: session.actorId,
    hostId: session.runtimeScope,
    runId: session.id,
  };
}

function readRun(session: AgentRunRecord, after?: number) {
  try {
    return agentBridge.getRun({ ...bridgeRun(session), after });
  } catch (error) {
    if (error instanceof AgentBridgeError && error.status === 404) return null;
    throw error;
  }
}

async function writeOutput(params: {
  session: AgentRunRecord;
  destination: Writable;
  follow: boolean;
  abortSignal?: AbortSignal;
}): Promise<void> {
  const { session, destination, follow, abortSignal } = params;
  let output: ComputerRunOutput | null = null;
  let after = 0;
  while (!abortSignal?.aborted) {
    const run = readRun(session, after);
    if (!run) break;
    output ??= new ComputerRunOutput(run.harness || "agent");
    for (const event of run.events) {
      after = event.seq;
      const text = output.append(event);
      if (text) destination.write(text);
    }
    if (run.endedAt) {
      destination.write(output.end());
      break;
    }
    if (!follow) break;
    await nextChange(session, abortSignal);
    await delay(OUTPUT_INTERVAL_MS);
  }
  await new Promise<void>((resolve) => destination.end(resolve));
}

/** Resolves on the run's next change, on an abort, or if the run is gone. */
function nextChange(
  session: AgentRunRecord,
  abortSignal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve) => {
    let stopWatching = () => {};
    const finish = () => {
      stopWatching();
      abortSignal?.removeEventListener("abort", finish);
      resolve();
    };
    if (abortSignal?.aborted || !readRun(session)) return resolve();
    stopWatching = agentBridge.watchRun({
      ...bridgeRun(session),
      onChange: finish,
    });
    abortSignal?.addEventListener("abort", finish, { once: true });
  });
}

function describeCompletion(run: BridgeRun): AgentRunCompletion {
  if (run.status === "stopped" || run.lost) {
    return {
      outcome: "failed",
      reason:
        run.error ?? "The run was stopped on the computer before it finished",
      failure: agentRunFailure("turn.interrupted"),
    };
  }
  const lastTurn = run.events.findLast(
    (event) => event.kind === "turn" && event.state === "idle",
  );
  const refused =
    lastTurn?.kind === "turn" && lastTurn.isError ? lastTurn.result : null;
  if (run.status === "exited" && !refused) {
    return lastTurn
      ? { outcome: "succeeded" }
      : {
          outcome: "failed",
          reason: "The harness ended without an answer",
          failure: agentRunFailure("turn.process_exited"),
        };
  }
  return {
    outcome: "failed",
    reason: refused || (run.error ?? undefined),
    failure: agentRunFailure("turn.exit_status"),
  };
}

/** The bridge knows no HTTP layer and no failure codes. */
async function asRunError<T>(operation: () => T | Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof AgentBridgeError)) throw error;
    // Not found and no answer both mean that the computer is not there.
    return Promise.reject(
      error.status === 404 || error.status >= 500
        ? unavailable(error.message)
        : new ApiError(error.status, error.message),
    );
  }
}

function unavailable(message: string): ApiError {
  return tagAgentRunFailure(
    new ApiError(409, message),
    "launch.computer_unavailable",
  );
}

/** By id alone, for facts about the computer; `chooseComputer` checks access. */
function findComputer(runtimeScope: string): AgentBridgeHostView | null {
  return agentBridge.findHost(runtimeScope);
}

function listNames(computers: AgentBridgeHostView[]): string {
  return computers.map((computer) => computer.name).join(", ");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
