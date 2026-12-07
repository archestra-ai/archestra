import { RUN_ID_HEADER } from "@archestra/shared";
import { HttpResponse, http } from "msw";
import config from "@/config";
import { createFastifyInstance } from "@/fastify-instance";
import { A2AContextModel, A2ATaskModel, AgentRunModel } from "@/models";
import LlmProviderApiKeyModelLinkModel from "@/models/llm-provider-api-key-model";
import ModelModel from "@/models/model";
import VirtualApiKeyModel from "@/models/virtual-api-key";
import { accessGrants, expect, test } from "@/test";
import { useMswServer } from "@/test/msw";
import modelRouterRoutes from "./model-router";

// An Agent Runtime harness that speaks Chat Completions sends no cache
// markers; a Claude model behind it gets breakpoints only on the run's own
// requests.
const server = useMswServer();
const ORIGIN = "https://anthropic.run-cache.example.test";
const MODEL = "claude-sonnet-4-6";
const added = { type: "ephemeral" };

test("adds cache breakpoints to an Agent Runtime run's Claude requests and to nothing else", async ({
  makeAdmin,
  makeAgent,
  makeLlmProviderApiKey,
  makeMember,
  makeOrganization,
  makeSecret,
}) => {
  config.llm.anthropic.baseUrl = ORIGIN;
  const organization = await makeOrganization();
  const user = await makeAdmin();
  await makeMember(user.id, organization.id, { role: "admin" });
  const agent = await makeAgent({
    organizationId: organization.id,
    agentType: "agent",
  });
  const model = await ModelModel.create({
    externalId: `anthropic/${MODEL}`,
    provider: "anthropic",
    modelId: MODEL,
    inputModalities: ["text"],
    outputModalities: ["text"],
  });
  const secret = await makeSecret({ secret: { apiKey: "test-key" } });
  const key = await makeLlmProviderApiKey(organization.id, secret.id, {
    provider: "anthropic",
    baseUrl: ORIGIN,
  });
  await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [model.id]);
  const virtualKey = () =>
    VirtualApiKeyModel.create({
      organizationId: organization.id,
      name: "Run cache test",
      ...accessGrants("org"),
      providerApiKeys: [{ provider: "anthropic", providerApiKeyId: key.id }],
    });
  const runKey = await virtualKey();
  const otherKey = await virtualKey();
  const context = await A2AContextModel.create({
    actorKind: "user",
    actorId: user.id,
  });
  const task = await A2ATaskModel.createForRun({
    contextId: context.id,
    agentId: agent.id,
  });
  await AgentRunModel.create({
    organizationId: organization.id,
    taskId: task.id,
    agentId: agent.id,
    actorKind: "user",
    actorId: user.id,
    actorUserId: user.id,
    workloadName: `agent-run-${task.id}`,
    backend: "kubernetes",
    runtimeScope: "archestra-dev",
    virtualApiKeyId: runKey.virtualKey.id,
  });

  const sent: Array<Record<string, unknown>> = [];
  server.use(
    http.post(`${ORIGIN}/v1/messages`, async ({ request }) => {
      sent.push((await request.json()) as Record<string, unknown>);
      return HttpResponse.json({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: MODEL,
        content: [{ type: "text", text: "answer" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 5 },
      });
    }),
  );
  const app = createFastifyInstance();
  await app.register(modelRouterRoutes);
  const send = async (params: {
    token: string;
    runId?: string;
  }): Promise<Record<string, unknown>> => {
    const response = await app.inject({
      method: "POST",
      url: `/v1/model-router/${agent.id}/chat/completions`,
      headers: {
        authorization: `Bearer ${params.token}`,
        ...(params.runId ? { [RUN_ID_HEADER]: params.runId } : {}),
      },
      payload: {
        model: `anthropic:${MODEL}`,
        messages: [
          { role: "system", content: "You are a coding agent." },
          { role: "user", content: "Fix the bug." },
        ],
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    const body = sent.at(-1);
    if (!body) throw new Error("Expected an upstream request");
    return body;
  };

  try {
    const cached = (body: Record<string, unknown>) => {
      expect(body.system).toEqual([
        {
          type: "text",
          text: "You are a coding agent.",
          cache_control: added,
        },
      ]);
      expect(body.messages).toEqual([
        {
          role: "user",
          content: [
            { type: "text", text: "Fix the bug.", cache_control: added },
          ],
        },
      ]);
      expect(body.cache_control).toBeUndefined();
    };
    cached(await send({ token: runKey.value, runId: task.id }));
    // A later turn in a retained workspace can still send an earlier
    // turn's id: the key decides, not the header's value.
    cached(await send({ token: runKey.value, runId: "an-earlier-turn" }));
    // A key on several run rows still belongs to a run.
    const retry = await A2ATaskModel.createForRun({
      contextId: context.id,
      agentId: agent.id,
    });
    await AgentRunModel.create({
      organizationId: organization.id,
      taskId: retry.id,
      agentId: agent.id,
      actorKind: "user",
      actorId: user.id,
      actorUserId: user.id,
      workloadName: `agent-run-${retry.id}`,
      backend: "kubernetes",
      runtimeScope: "archestra-dev",
      virtualApiKeyId: runKey.virtualKey.id,
    });
    expect(
      await AgentRunModel.findByVirtualApiKeyId(runKey.virtualKey.id),
    ).toBe("ambiguous");
    cached(await send({ token: runKey.value, runId: task.id }));

    // Not the run's traffic: another key naming the run, or the run's key
    // without its header.
    for (const other of [
      await send({ token: otherKey.value, runId: task.id }),
      await send({ token: runKey.value }),
    ]) {
      expect(other.system).toBe("You are a coding agent.");
      expect(JSON.stringify(other)).not.toContain("cache_control");
    }
  } finally {
    await app.close();
  }
});
