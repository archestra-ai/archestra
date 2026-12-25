import { HttpResponse, http } from "msw";
import config from "@/config";
import {
  A2AContextModel,
  A2ATaskModel,
  AgentRunModel,
  LimitModel,
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
} from "@/models";
import { afterEach, expect, test, vi } from "@/test";
import { useMswServer } from "@/test/msw";
import { drainBackgroundWork } from "@/utils/background-work";
import { kubernetesAgentRuntimeBackendDriver as backend } from "./backends/kubernetes";
import { runTaskInAgentRuntime } from "./pod-run";
import { agentRunFailure, imageEnvelopeFailure } from "./run-failure";

useMswServer(
  http.post("http://127.0.0.1:9000/v1/openai/:agentId/chat/completions", () =>
    HttpResponse.json(
      { error: { message: "Title unavailable" } },
      { status: 400 },
    ),
  ),
);
afterEach(drainBackgroundWork);

const RATE_LIMIT_REASON =
  "Claude Code reached a rate limit. Retry when account capacity is available. (Runtime exit status 1.)";
const GROK_UNAVAILABLE_REASON =
  "Grok Build could not complete the turn because a model request failed or got no answer. Check the configured provider credential, model availability, the LLM budget and limits, and network access, then retry. (Runtime exit status 1.)";
const OUTPUT_LIMIT_REASON =
  "Grok Build stopped because the model reached its output limit. (Runtime exit status 1.)";
const OOM_REASON = "The agent ran out of memory.";
const EVICTED_REASON = "Kubernetes evicted the pod.";
const QUOTA_REASON =
  "The model provider's API key or subscription has no usage left, so the run cannot make more model calls. It works again once the provider's credit, spend limit or plan usage refills, or with another account.";
const BUDGET_REASON =
  "The run used its whole metered LLM budget of $1 for this turn, so it cannot make more model calls. Each new turn gets a new budget of this size; start a new run for a larger one.";

test.for([
  {
    name: "records the image envelope classification",
    spendDollars: 0,
    failure: imageEnvelopeFailure("claude_rate_limit"),
    clientReason: RATE_LIMIT_REASON,
    expected: { code: "image.claude_rate_limit", retriable: true },
    reason: RATE_LIMIT_REASON,
  },
  {
    name: "reports an exhausted run budget ahead of the client's own error",
    spendDollars: 5,
    failure: imageEnvelopeFailure("grok_unavailable"),
    clientReason: GROK_UNAVAILABLE_REASON,
    expected: { code: "budget.exceeded", retriable: false },
    reason: `${BUDGET_REASON} The run also reported: ${GROK_UNAVAILABLE_REASON}`,
  },
  {
    name: "keeps the client's own stop when the call that crossed the budget failed for another reason",
    spendDollars: 5,
    failure: imageEnvelopeFailure("grok_turn_failed"),
    clientReason: OUTPUT_LIMIT_REASON,
    expected: { code: "budget.exceeded", retriable: false },
    reason: `${BUDGET_REASON} The run also reported: ${OUTPUT_LIMIT_REASON}`,
  },
  {
    name: "reports the budget alone when the client gave no reason",
    spendDollars: 5,
    failure: agentRunFailure("turn.exit_status"),
    clientReason: undefined,
    expected: { code: "budget.exceeded", retriable: false },
    reason: BUDGET_REASON,
  },
  {
    name: "keeps a pod failure next to a spent budget without escalating it",
    spendDollars: 5,
    failure: agentRunFailure("pod.oom_killed"),
    clientReason: OOM_REASON,
    expected: { code: "budget.exceeded", retriable: false },
    reason: `${BUDGET_REASON} The run also reported: ${OOM_REASON}`,
  },
  {
    name: "keeps a pod failure when the budget is not spent",
    spendDollars: 0,
    failure: agentRunFailure("pod.evicted"),
    clientReason: EVICTED_REASON,
    expected: { code: "pod.evicted", retriable: true },
    reason: EVICTED_REASON,
  },
  {
    name: "fails over at once when the provider says the key or subscription has no usage left",
    spendDollars: 0,
    providerRefusal: "credit_exhausted (429)",
    retries: 2,
    failure: imageEnvelopeFailure("grok_unavailable"),
    clientReason: GROK_UNAVAILABLE_REASON,
    expected: { code: "provider.quota_exhausted", retriable: false },
    reason: `${QUOTA_REASON} The run also reported: ${GROK_UNAVAILABLE_REASON}`,
    // Once on the Agent, once on the fallback: no retry on the same Agent.
    launches: 2,
  },
  {
    name: "does not read a refusal older than the lookback window, and keeps the client's own failure",
    spendDollars: 0,
    providerRefusal: "credit_exhausted (402)",
    refusalMinutesAgo: 45,
    failure: imageEnvelopeFailure("grok_unavailable"),
    clientReason: GROK_UNAVAILABLE_REASON,
    expected: { code: "image.grok_unavailable", retriable: true },
    reason: GROK_UNAVAILABLE_REASON,
  },
  {
    name: "still retries a transient rate limit on the same Agent before failing over",
    spendDollars: 0,
    providerRefusal: "rate_limited (429)",
    retries: 1,
    failure: imageEnvelopeFailure("claude_rate_limit"),
    clientReason: RATE_LIMIT_REASON,
    expected: { code: "image.claude_rate_limit", retriable: true },
    reason: RATE_LIMIT_REASON,
    // A first try and one retry on the Agent, then the same on the fallback.
    launches: 4,
  },
  {
    name: "ends the turn on a spent budget even when the provider also has no usage left",
    spendDollars: 5,
    providerRefusal: "credit_exhausted (402)",
    retries: 2,
    failure: imageEnvelopeFailure("grok_unavailable"),
    clientReason: GROK_UNAVAILABLE_REASON,
    expected: { code: "budget.exceeded", retriable: false },
    reason: `${BUDGET_REASON} The run also reported: ${GROK_UNAVAILABLE_REASON}`,
  },
] as Array<{
  name: string;
  spendDollars: number;
  providerRefusal?: string;
  refusalMinutesAgo?: number;
  retries?: number;
  failure: ReturnType<typeof agentRunFailure>;
  clientReason: string | undefined;
  expected: { code: string; retriable: boolean };
  reason: string;
  launches?: number;
}>)(
  "a failed turn $name",
  async (
    {
      spendDollars,
      providerRefusal,
      refusalMinutesAgo,
      retries,
      failure,
      clientReason,
      expected,
      reason,
      launches,
    },
    {
      makeInteraction,
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    },
  ) => {
    config.agentRuntime.platformBaseUrl = "https://platform.example.test";
    vi.spyOn(backend, "isEnabled", "get").mockReturnValue(true);
    vi.spyOn(backend, "assertReady").mockResolvedValue();
    const org = await makeOrganization();
    const user = await makeAdmin();
    await makeMember(user.id, org.id, { role: "admin" });
    const secret = await makeSecret({
      secret: { apiKey: "test-upstream-key" },
    });
    const key = await makeLlmProviderApiKey(org.id, secret.id, {
      provider: "openai",
    });
    const model = await ModelModel.create({
      externalId: "openai/test-budget-model",
      provider: "openai",
      modelId: "test-budget-model",
      inputModalities: ["text"],
      outputModalities: ["text"],
      supportsToolCalling: true,
      promptPricePerToken: "0.001",
      completionPricePerToken: "0.001",
      lastSyncedAt: new Date(),
    });
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
      model.id,
    ]);
    const agent = await makeAgent({
      organizationId: org.id,
      authorId: user.id,
      agentType: "agent",
      modelId: model.id,
      llmApiKeyId: key.id,
    });
    // A failover target: a spent budget must not start the turn again on it.
    const fallback = await makeAgent({
      organizationId: org.id,
      authorId: user.id,
      agentType: "agent",
      modelId: model.id,
      llmApiKeyId: key.id,
      runtime: {
        image: "test-agent:latest",
        command: null,
        inferenceProtocol: "openai_chat",
        backend: "kubernetes",
        steerMode: "pipe",
        privileged: false,
        environment: null,
        credentials: null,
        ttlHours: null,
        idleTimeoutMinutes: null,
      },
    });
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: user.id,
    });
    const task = await A2ATaskModel.createForRun({
      contextId: context.id,
      agentId: agent.id,
    });
    const launch = vi.spyOn(backend, "launch").mockResolvedValue();
    vi.spyOn(backend, "stageInputs").mockResolvedValue();
    vi.spyOn(backend, "waitUntilRunning").mockResolvedValue();
    vi.spyOn(backend, "streamOutput").mockImplementation(
      async ({ destination }) => {
        destination.end();
      },
    );
    vi.spyOn(backend, "snapshotOutput").mockImplementation(
      async ({ destination }) => {
        destination.end();
      },
    );
    vi.spyOn(backend, "stopRun").mockResolvedValue(undefined);
    vi.spyOn(backend, "releaseRun").mockResolvedValue();
    vi.spyOn(backend, "waitForCompletion").mockImplementation(
      async ({ session }) => {
        if (spendDollars > 0) {
          if (!session.virtualApiKeyId) throw new Error("Expected a run key");
          // 1,000 tokens at $0.001 each, per dollar of spend.
          await LimitModel.updateTokenLimitUsage(
            "virtual_key",
            session.virtualApiKeyId,
            model.modelId,
            spendDollars * 1_000,
            0,
          );
        }
        if (providerRefusal) {
          if (!session.virtualApiKeyId) throw new Error("Expected a run key");
          // What the proxy records for the request the provider refused.
          if (refusalMinutesAgo !== undefined)
            // A long turn: it started well before the refusal.
            session.startedAt = new Date(Date.now() - 120 * 60_000);
          await makeInteraction(session.agentId, {
            virtualKeyId: session.virtualApiKeyId,
            failureReason: providerRefusal,
            ...(refusalMinutesAgo !== undefined && {
              createdAt: new Date(Date.now() - refusalMinutesAgo * 60_000),
            }),
          });
        }
        return {
          outcome: "failed",
          reason: clientReason,
          failure,
        };
      },
    );

    await expect(
      runTaskInAgentRuntime({
        runtime: {
          agentId: agent.id,
          accountLock: null,
          organizationId: org.id,
          environmentId: null,
          secretId: null,
          image: "test-agent:latest",
          command: null,
          inferenceProtocol: "openai_chat",
          backend: "kubernetes",
          steerMode: "pipe",
          privileged: false,
          environment: null,
          credentials: null,
          ttlHours: null,
          maxCostUsd: 1,
          idleTimeoutMinutes: null,
        },
        taskId: task.id,
        agentId: agent.id,
        actor: { kind: "user", id: user.id, organizationId: org.id },
        organizationId: org.id,
        runMode: "one_shot",
        task: "Review the change",
        title: "acme/widgets#12",
        modelId: model.id,
        llmApiKeyId: key.id,
        subagentExecutionPolicy: {
          retries: retries ?? 0,
          fallbackAgentIds: [fallback.id],
        },
      }),
    ).rejects.toThrow(reason);

    const settled = await A2ATaskModel.findById(task.id);
    expect(settled?.state).toBe("TASK_STATE_FAILED");
    expect(settled?.statusReason).toBe(reason);
    expect(settled?.failure).toEqual(expected);
    // Unspent failures fail over to the fallback; a spent budget ends the turn.
    expect(launch).toHaveBeenCalledTimes(
      launches ?? (spendDollars > 0 ? 1 : 2),
    );
    expect((await AgentRunModel.findByTaskId(task.id))?.title).toBe(
      "acme/widgets#12",
    );
  },
);
