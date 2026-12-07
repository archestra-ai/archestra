import { AgentModel, AgentRunModel } from "@/models";
import ServiceAccountFederatedCredentialModel from "@/models/service-account-federated-credential";
import type {
  AgentRunCaller,
  AgentRunStartedRuns,
  AgentRunStartedVia,
  AgentRunTrace,
  SelectServiceAccountToken,
} from "@/types";

const GITHUB_ACTIONS_OIDC_ISSUER =
  "https://token.actions.githubusercontent.com";

/** Deep enough for any real delegation chain; a longer one is cut short. */
const MAX_TRACE_HOPS = 10;

/** More runs than anyone reads in a run's details; the rest are cut. */
const MAX_STARTED_RUNS = 25;

/** The Agent run whose session started another, as the run model reads it. */
type CallerRun = {
  agentId: string;
  agentName: string;
  runId: string;
  runTitle: string;
  workloadName: string;
};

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
 * Each run's most specific stored caller: the Agent run that started its
 * session when the viewer can read that Agent, else what its start recorded.
 * Null leaves the run to the account that started it.
 */
export async function resolveRunCallers<
  T extends {
    agentId: string;
    callerRun: CallerRun | null;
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
  const canRead = agentReadabilityChecker(params);
  const readable = new Set<string>();
  for (const agentId of new Set(
    params.runs.flatMap((run) => run.callerRun?.agentId ?? []),
  )) {
    if (await canRead(agentId)) readable.add(agentId);
  }
  return params.runs.map(({ callerRun, startedVia, ...run }) => ({
    ...run,
    caller:
      callerRun && readable.has(callerRun.agentId)
        ? agentCaller(callerRun)
        : startedVia
          ? startedViaCaller(startedVia, run.agentId)
          : null,
  }));
}

/**
 * Everything that led to a run's session, walked up one session at a time:
 * each Agent run that started the next, then what started the first of them.
 * The walk stops at the first Agent the viewer cannot read, so a hidden
 * Agent never reveals what started it.
 */
async function resolveRunTrace(params: {
  workloadName: string;
  userId: string;
  organizationId: string;
}): Promise<AgentRunTrace> {
  const canRead = agentReadabilityChecker(params);
  const steps: AgentRunTrace["steps"] = [];
  const seen = new Set<string>();
  let workloadName = params.workloadName;
  for (let hop = 0; hop < MAX_TRACE_HOPS; hop++) {
    seen.add(workloadName);
    const session = await AgentRunModel.findSessionProvenance({
      organizationId: params.organizationId,
      workloadName,
    });
    if (!session) return { steps, truncated: false };
    const { callerRun } = session;
    if (!callerRun) {
      steps.unshift(
        session.startedVia
          ? startedViaCaller(session.startedVia, session.agentId)
          : { kind: "account", ...session.account },
      );
      return { steps, truncated: false };
    }
    if (!(await canRead(callerRun.agentId))) {
      steps.unshift({ kind: "hidden" });
      return { steps, truncated: false };
    }
    steps.unshift(agentCaller(callerRun));
    // Sessions cannot start their own ancestors, but a loop must not spin.
    if (seen.has(callerRun.workloadName)) return { steps, truncated: true };
    workloadName = callerRun.workloadName;
  }
  return { steps, truncated: true };
}

/**
 * The runs a run's session started. Those in an Agent the viewer cannot read
 * are only counted, never named.
 */
async function resolveStartedRuns(params: {
  workloadName: string;
  userId: string;
  organizationId: string;
}): Promise<AgentRunStartedRuns> {
  const canRead = agentReadabilityChecker(params);
  const sessions = await AgentRunModel.findStartedSessions({
    organizationId: params.organizationId,
    workloadName: params.workloadName,
    limit: MAX_STARTED_RUNS + 1,
  });
  const listed = sessions.slice(0, MAX_STARTED_RUNS);
  const runs: AgentRunStartedRuns["runs"] = [];
  for (const session of listed) {
    if (await canRead(session.agentId)) runs.push(session);
  }
  return {
    runs,
    hiddenCount: listed.length - runs.length,
    truncated: sessions.length > MAX_STARTED_RUNS,
  };
}

/**
 * One run's chain, its caller (the step right before it), and the runs it
 * started in turn.
 */
export async function resolveRunProvenance(params: {
  workloadName: string;
  userId: string;
  organizationId: string;
}): Promise<{
  caller: AgentRunCaller | null;
  trace: AgentRunTrace;
  startedRuns: AgentRunStartedRuns;
}> {
  const [trace, startedRuns] = await Promise.all([
    resolveRunTrace(params),
    resolveStartedRuns(params),
  ]);
  const last = trace.steps.at(-1);
  return {
    caller:
      last && last.kind !== "account" && last.kind !== "hidden" ? last : null,
    trace,
    startedRuns,
  };
}

/** The Slack thread a chat start names, in the browser. */
export function slackThreadUrl(thread: {
  workspaceId: string | null;
  channelId: string;
  threadId: string;
}): string | null {
  if (!thread.workspaceId) return null;
  const channel = encodeURIComponent(thread.channelId);
  return `https://app.slack.com/client/${encodeURIComponent(thread.workspaceId)}/${channel}/thread/${channel}-${encodeURIComponent(thread.threadId)}`;
}

// ===

function agentCaller({
  workloadName: _workloadName,
  ...run
}: CallerRun): AgentRunCaller {
  return { kind: "agent", ...run };
}

function startedViaCaller(
  startedVia: AgentRunStartedVia,
  agentId: string,
): AgentRunCaller {
  switch (startedVia.kind) {
    case "githubWorkflow":
      return {
        kind: "githubWorkflow",
        workflowRef: startedVia.workflowRef,
        url: githubWorkflowUrl(startedVia.workflowRef),
      };
    case "chat":
      return {
        kind: "chat",
        provider: startedVia.provider,
        channelId: startedVia.channelId,
        channelName: startedVia.channelName,
        url:
          startedVia.provider === "slack" ? slackThreadUrl(startedVia) : null,
      };
    case "email":
      return {
        kind: "email",
        fromAddress: startedVia.fromAddress,
        subject: startedVia.subject,
      };
    case "schedule":
      return {
        kind: "schedule",
        triggerId: startedVia.triggerId,
        triggerName: startedVia.triggerName,
        projectId: startedVia.projectId,
        agentId,
      };
  }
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

/** Whether the viewer may open an Agent, as the run list decides it. */
function agentReadabilityChecker(params: {
  userId: string;
  organizationId: string;
}) {
  const cache = new Map<string, Promise<boolean>>();
  return (agentId: string) => {
    let readable = cache.get(agentId);
    if (!readable) {
      readable = AgentModel.findById(agentId, params.userId, true).then(
        (agent) => agent?.organizationId === params.organizationId,
      );
      cache.set(agentId, readable);
    }
    return readable;
  };
}
