import { ApiError } from "@/types";
import { computerAgentRuntimeBackendDriver } from "./computer";
import { kubernetesAgentRuntimeBackendDriver } from "./kubernetes";
import type {
  AgentRuntimeBackendDriver,
  AgentRuntimeBackendName,
  AgentRuntimeWorkspaceFilesDriver,
} from "./types";

export type {
  AgentRunLaunchSpec,
  AgentRunSurroundings,
  AgentRuntimeBackendDriver,
  AgentRuntimeWorkspaceFilesDriver,
} from "./types";

/**
 * Every Agent Runtime backend this deployment knows how to drive.
 *
 * Adding one — a VM per task, a hosted session — is a
 * new implementation of `AgentRuntimeBackendDriver` plus an entry here. Nothing in the A2A
 * task lifecycle, the routes or the UI changes.
 *
 * A deployment runs Agents on one of them: on its cluster where it has one,
 * and otherwise on the computers of the people who use it.
 */
const BACKENDS: Record<AgentRuntimeBackendName, AgentRuntimeBackendDriver> = {
  kubernetes: kubernetesAgentRuntimeBackendDriver,
  computer: computerAgentRuntimeBackendDriver,
};

/**
 * The backend an Agent Runtime configuration uses.
 *
 * Refuses rather than falling back: silently running work somewhere other than
 * where the Agent says would make its environment and egress rules a lie.
 */
export function resolveAgentRuntimeBackendDriver(
  name: AgentRuntimeBackendName,
): AgentRuntimeBackendDriver {
  const backend = getAgentRuntimeBackendDriver(name);
  if (!backend.isEnabled) {
    throw new ApiError(
      503,
      `The "${name}" Agent Runtime backend is not available on this deployment, so this task cannot run`,
    );
  }
  return backend;
}

/** New launches must await discovery, rather than treating a cold cache as unavailable. */
export async function prepareAgentRuntimeBackendDriver(
  name: AgentRuntimeBackendName,
): Promise<AgentRuntimeBackendDriver> {
  const backend = getAgentRuntimeBackendDriver(name);
  await backend.assertReady();
  return backend;
}

/** Whether this installation has at least one usable Agent Runtime backend. */
export function isAnyAgentRuntimeBackendDriverEnabled(): boolean {
  return Object.values(BACKENDS).some((backend) => backend.isEnabled);
}

/** Whether runs recorded on this backend can still be reached. */
export function isAgentRuntimeBackendDriverEnabled(
  name: AgentRuntimeBackendName,
): boolean {
  return BACKENDS[name]?.isEnabled ?? false;
}

/** Whether a run on this backend has a terminal to attach to. */
export function hasAgentRuntimeTerminal(
  name: AgentRuntimeBackendName,
): boolean {
  return Boolean(BACKENDS[name]?.attach);
}

/** The backend new Agents of this deployment run on. */
export function deploymentAgentRuntimeBackendName(): AgentRuntimeBackendName {
  const enabled = Object.values(BACKENDS).find((backend) => backend.isEnabled);
  return enabled?.name ?? "kubernetes";
}

/** The backend of a run whose files the platform can reach. */
export function resolveWorkspaceFilesDriver(
  name: AgentRuntimeBackendName,
): AgentRuntimeWorkspaceFilesDriver {
  const backend = resolveAgentRuntimeBackendDriver(name);
  if (!hasWorkspaceFiles(backend)) {
    throw new ApiError(
      409,
      "This run worked on its owner's computer, and its files are only there. Open them on that computer.",
    );
  }
  return backend;
}

function hasWorkspaceFiles(
  backend: AgentRuntimeBackendDriver,
): backend is AgentRuntimeWorkspaceFilesDriver {
  return Boolean(
    backend.accessWorkspaceFile &&
    backend.runWorkspaceTransferCommand &&
    backend.readWorkspaceTransferRange,
  );
}

function getAgentRuntimeBackendDriver(
  name: AgentRuntimeBackendName,
): AgentRuntimeBackendDriver {
  const backend = BACKENDS[name];
  if (!backend) {
    throw new ApiError(400, `Unknown Agent Runtime backend "${name}"`);
  }
  return backend;
}
