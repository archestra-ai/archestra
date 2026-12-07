import type { EnvironmentTarget } from "@archestra/sandbox-rs";
import config from "@/config";
import { daggerEnvironmentRuntimeManager } from "@/k8s/dagger-environment-runtime/manager";
import logger from "@/logging";
import { AgentModel, EnvironmentModel, OrganizationModel } from "@/models";
import { SkillSandboxError } from "@/skills-sandbox/types";

/**
 * Resolve the sandbox target for an agent.
 *
 * An agent bound to an Environment always routes to that environment's own
 * engine, carrying its egress policy. An operator-supplied runner host does NOT
 * override that: running such an agent on the shared engine would give its code
 * that engine's egress and silently defeat the environment's network isolation,
 * so this fails closed instead.
 *
 * An agent with its own network policy always routes to its own engine, in its
 * bound environment's namespace (or the organization default when unbound), and
 * fails closed the same way, whatever runner host is configured.
 *
 * An unbound agent routes to its organization's default engine, unless a runner
 * host is configured — then it returns undefined, meaning "use the process-default
 * engine", and no org-default engine is provisioned. Also returns undefined when
 * the org can't be resolved.
 */
export async function resolveAgentSandboxTarget(params: {
  agentId: string;
  organizationId: string;
}): Promise<EnvironmentTarget | undefined> {
  const { agentId, organizationId } = params;

  const agent = await AgentModel.findById(agentId);
  if (agent?.networkPolicy) {
    return resolveAgentEngineTarget({
      agent: {
        id: agent.id,
        name: agent.name,
        environmentId: agent.environmentId,
      },
      organizationId,
    });
  }
  if (!agent?.environmentId) {
    // Unbound agent → the organization's default engine. But when an operator
    // configured an explicit runner host (a BYO engine), defer to it: returning
    // undefined routes the run to that process-default engine unchanged.
    if (config.daggerRuntime.runnerHost) return undefined;
    const organization =
      await OrganizationModel.getDefaultEngineTarget(organizationId);
    if (!organization) return undefined;
    return daggerEnvironmentRuntimeManager.organizationDefaultTarget(
      organization,
    );
  }

  // The agent IS bound to an environment, so its sandbox MUST run on that
  // environment's isolated engine (carrying the environment's egress policy).
  // Fail closed if that engine can't be resolved — never fall back to the shared
  // default engine, which would run the agent's code with unrestricted egress
  // and silently defeat the environment's network isolation.
  const environment = await EnvironmentModel.findByIdForOrganization(
    agent.environmentId,
    organizationId,
  );
  if (!environment) {
    // SkillSandboxError reaches the caller verbatim; a plain Error is flattened
    // to "an internal error", stranding whoever has to fix the deployment.
    logger.error(
      { agentId, environmentId: agent.environmentId, organizationId },
      "[Sandbox] bound agent's environment was not found",
    );
    throw new SkillSandboxError(
      `Agent is bound to environment ${agent.environmentId}, which was not found — refusing to run on the shared runtime.`,
    );
  }
  const target =
    daggerEnvironmentRuntimeManager.environmentTargetForEnvironment(
      environment,
    );
  if (!target) {
    logger.error(
      { agentId, environmentId: environment.id, organizationId },
      "[Sandbox] could not resolve the isolated runtime for a bound agent",
    );
    throw new SkillSandboxError(
      `Could not resolve the isolated runtime for environment "${environment.name}" — refusing to run on the shared runtime. Is the orchestrator (Kubernetes) configured?`,
    );
  }
  return target;
}

/**
 * The engine of an agent with its own network policy. Its sandbox MUST run
 * there: the shared or environment engine would give its code a different
 * egress policy than the one the agent declares, so every miss fails closed.
 */
async function resolveAgentEngineTarget(params: {
  agent: { id: string; name: string; environmentId: string | null };
  organizationId: string;
}): Promise<EnvironmentTarget> {
  const { agent, organizationId } = params;
  let namespace: string | null;
  if (agent.environmentId) {
    const environment = await EnvironmentModel.findByIdForOrganization(
      agent.environmentId,
      organizationId,
    );
    if (!environment) {
      logger.error(
        {
          agentId: agent.id,
          environmentId: agent.environmentId,
          organizationId,
        },
        "[Sandbox] bound agent's environment was not found",
      );
      throw new SkillSandboxError(
        `Agent is bound to environment ${agent.environmentId}, which was not found — refusing to run on the shared runtime.`,
      );
    }
    namespace = environment.namespace;
  } else {
    const organization =
      await OrganizationModel.getDefaultEngineTarget(organizationId);
    if (!organization) {
      throw new SkillSandboxError(
        `Could not resolve the isolated runtime for agent "${agent.name}" — refusing to run on the shared runtime.`,
      );
    }
    namespace = organization.defaultEnvironmentNamespace;
  }
  const target = daggerEnvironmentRuntimeManager.agentTarget({
    id: agent.id,
    namespace,
  });
  if (!target) {
    logger.error(
      { agentId: agent.id, organizationId },
      "[Sandbox] could not resolve the isolated runtime for an agent with its own network policy",
    );
    throw new SkillSandboxError(
      `Could not resolve the isolated runtime for agent "${agent.name}", which has its own network policy — refusing to run on the shared runtime. Is the orchestrator (Kubernetes) configured?`,
    );
  }
  return target;
}
