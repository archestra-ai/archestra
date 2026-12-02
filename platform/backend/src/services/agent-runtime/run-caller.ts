import { AgentModel, AgentRunModel } from "@/models";
import ServiceAccountFederatedCredentialModel from "@/models/service-account-federated-credential";
import type {
  AgentRunCaller,
  AgentRunStartedVia,
  SelectServiceAccountToken,
} from "@/types";

const GITHUB_ACTIONS_OIDC_ISSUER =
  "https://token.actions.githubusercontent.com";

/**
 * How a run start arrived, when it carried more than the account behind it.
 * A token exchanged through a GitHub Actions federated credential that pins
 * `job_workflow_ref` names its workflow: the exchange refuses any other.
 */
export async function startedViaForToken(params: {
  token: SelectServiceAccountToken | undefined;
  organizationId: string;
}): Promise<AgentRunStartedVia | null> {
  const { token } = params;
  if (!token?.federatedCredentialId) return null;
  const credential = await ServiceAccountFederatedCredentialModel.findById({
    id: token.federatedCredentialId,
    serviceAccountId: token.serviceAccountId,
    organizationId: params.organizationId,
  });
  const workflowRef = credential?.claimConditions.job_workflow_ref;
  if (credential?.issuer !== GITHUB_ACTIONS_OIDC_ISSUER || !workflowRef) {
    return null;
  }
  return { kind: "githubWorkflow", workflowRef };
}

/**
 * Each run's most specific stored caller: the Agent run that started it when
 * the viewer can read that Agent, else how the start arrived. Null leaves the
 * run to the account that started it.
 */
export async function resolveRunCallers<
  T extends {
    callerRun: {
      agentId: string;
      agentName: string;
      runId: string;
      runTitle: string;
    } | null;
    startedVia: AgentRunStartedVia | null;
  },
>(params: {
  runs: T[];
  userId: string;
  organizationId: string;
}): Promise<
  (Omit<T, "callerRun" | "startedVia"> & {
    caller: AgentRunCaller | null;
  })[]
> {
  const callerAgentIds = [
    ...new Set(params.runs.flatMap((run) => run.callerRun?.agentId ?? [])),
  ];
  const readable = new Set<string>();
  for (const agentId of callerAgentIds) {
    const agent = await AgentModel.findById(agentId, params.userId, true);
    if (agent?.organizationId === params.organizationId) readable.add(agentId);
  }
  return params.runs.map(({ callerRun, startedVia, ...run }) => ({
    ...run,
    caller:
      callerRun && readable.has(callerRun.agentId)
        ? { kind: "agent" as const, ...callerRun }
        : startedVia
          ? {
              kind: "githubWorkflow" as const,
              workflowRef: startedVia.workflowRef,
              url: githubWorkflowUrl(startedVia.workflowRef),
            }
          : null,
  }));
}

/**
 * The workflow file a `job_workflow_ref` names, on github.com:
 * `owner/repo/.github/workflows/x.yml@refs/heads/main` opens
 * `https://github.com/owner/repo/blob/main/.github/workflows/x.yml`.
 */
function githubWorkflowUrl(workflowRef: string): string | null {
  const match = /^([^/]+)\/([^/]+)\/(.+)@refs\/(?:heads|tags)\/(.+)$/.exec(
    workflowRef,
  );
  if (!match) return null;
  const [, owner, repo, path, ref] = match;
  return `https://github.com/${owner}/${repo}/blob/${ref}/${path}`;
}

/** One run's caller, as `resolveRunCallers` names it. */
export async function resolveRunCaller(params: {
  taskId: string;
  userId: string;
  organizationId: string;
}): Promise<AgentRunCaller | null> {
  const facts = await AgentRunModel.findCallerFacts(params);
  if (!facts) return null;
  const [resolved] = await resolveRunCallers({ ...params, runs: [facts] });
  return resolved.caller;
}
