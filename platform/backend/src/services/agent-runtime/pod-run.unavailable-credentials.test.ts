import { HttpResponse, http } from "msw";
import config from "@/config";
import {
  A2AContextModel,
  A2ATaskModel,
  AgentRunModel,
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  UserCredentialModel,
} from "@/models";
import { afterEach, expect, test, vi } from "@/test";
import { useMswServer } from "@/test/msw";
import type { ResolvedAgentRuntime } from "@/types";
import { drainBackgroundWork } from "@/utils/background-work";
import { kubernetesAgentRuntimeBackendDriver as backend } from "./backends/kubernetes";
import { runTaskInAgentRuntime } from "./pod-run";

useMswServer(
  http.post("http://127.0.0.1:9000/v1/openai/:agentId/chat/completions", () =>
    HttpResponse.json(
      { error: { message: "Title unavailable" } },
      { status: 400 },
    ),
  ),
);
afterEach(drainBackgroundWork);

test("a run records the optional personal credentials it starts without", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
  makeSecret,
  makeLlmProviderApiKey,
  makeAgent,
}) => {
  config.agentRuntime.platformBaseUrl = "https://platform.example.test";
  vi.spyOn(backend, "isEnabled", "get").mockReturnValue(true);
  vi.spyOn(backend, "assertReady").mockResolvedValue();
  const org = await makeOrganization();
  const user = await makeAdmin();
  await makeMember(user.id, org.id, { role: "admin" });
  const secret = await makeSecret({ secret: { apiKey: "test-upstream-key" } });
  const key = await makeLlmProviderApiKey(org.id, secret.id, {
    provider: "openai",
  });
  const model = await ModelModel.create({
    externalId: "openai/unavailable-credentials-model",
    provider: "openai",
    modelId: "unavailable-credentials-model",
    inputModalities: ["text"],
    outputModalities: ["text"],
    supportsToolCalling: true,
    lastSyncedAt: new Date(),
  });
  await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [model.id]);
  const agent = await makeAgent({
    organizationId: org.id,
    authorId: user.id,
    agentType: "agent",
    modelId: model.id,
    llmApiKeyId: key.id,
  });
  const runtime: ResolvedAgentRuntime = {
    agentId: agent.id,
    accountLock: null,
    organizationId: org.id,
    environmentId: null,
    secretId: null,
    image: "test-agent:v1",
    command: null,
    inferenceProtocol: "openai_chat",
    backend: "kubernetes",
    steerMode: "pipe",
    privileged: false,
    environment: null,
    credentials: [
      {
        key: "GITHUB_TOKEN",
        scope: "per_user",
        label: "GitHub token",
        required: false,
      },
      {
        key: "LINEAR_TOKEN",
        scope: "per_user",
        label: "Linear token",
        required: false,
      },
    ],
    ttlHours: null,
    maxCostUsd: null,
    idleTimeoutMinutes: null,
  };
  await UserCredentialModel.upsert({
    organizationId: org.id,
    userId: user.id,
    agentId: agent.id,
    key: "LINEAR_TOKEN",
    value: "linear-token",
  });
  const context = await A2AContextModel.create({
    actorKind: "user",
    actorId: user.id,
  });
  const task = await A2ATaskModel.createForRun({
    contextId: context.id,
    agentId: agent.id,
  });
  // Stop at the backend: the run record is what this test is about.
  vi.spyOn(backend, "launch").mockRejectedValue(new Error("captured"));
  vi.spyOn(backend, "teardown").mockResolvedValue();
  vi.spyOn(backend, "releaseRun").mockResolvedValue();
  vi.spyOn(backend, "stopRun").mockResolvedValue(undefined);

  await expect(
    runTaskInAgentRuntime({
      runtime,
      taskId: task.id,
      agentId: agent.id,
      actor: { kind: "user", id: user.id, organizationId: org.id },
      organizationId: org.id,
      runMode: "one_shot",
      task: "Open a pull request",
      modelId: null,
      llmApiKeyId: null,
    }),
  ).rejects.toThrow("captured");

  const run = await AgentRunModel.findByTaskId(task.id);
  expect(run?.unavailableCredentials).toEqual([
    { key: "GITHUB_TOKEN", label: "GitHub token" },
  ]);
});
