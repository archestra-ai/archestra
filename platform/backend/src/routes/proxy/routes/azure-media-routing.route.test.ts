/**
 * Azure media models the OpenAI v1 surface does not serve: Microsoft's MAI
 * image models answer at the resource's `/mai/v1`, FLUX at
 * `/providers/blackforestlabs/v1/<model>`, and Whisper only on the classic
 * deployment routes. The proxy picks the route from the deployment's
 * verified backing model, never from its alias. The upstream is faked at the
 * network boundary, so the real adapters and HTTP client run.
 */

import { azureModelEvidence } from "@archestra/shared/azure-models";
import { HttpResponse, http } from "msw";
import config from "@/config";
import { createFastifyInstance } from "@/fastify-instance";
import {
  InteractionModel,
  LlmProviderApiKeyModel,
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  VirtualApiKeyModel,
} from "@/models";
import authRoutes from "@/routes/auth";
import {
  accessGrants,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "@/test";
import { useMswServer } from "@/test/msw";
import type { Agent } from "@/types";
import { azureCapabilityConfigurationHash } from "@/utils/azure-capability-scope";
import azureProxyRoutes from "./azure";

const RESOURCE = "https://media-res.services.ai.azure.com";

describe("Azure media routing by backing model", () => {
  const server = useMswServer();
  let app: Awaited<ReturnType<typeof createFastifyInstance>>;
  let agent: Agent;
  let virtualKey: string;

  beforeEach(async ({ makeAgent, makeSecret, makeLlmProviderApiKey }) => {
    config.llmProxy.plugins = [];
    app = createFastifyInstance();
    await app.register(authRoutes);
    await app.register(azureProxyRoutes);
    agent = await makeAgent({ agentType: "llm_proxy", isDefault: true });
    const secret = await makeSecret({ secret: { apiKey: "azure-key" } });
    const created = await makeLlmProviderApiKey(
      agent.organizationId,
      secret.id,
      { provider: "azure", baseUrl: `${RESOURCE}/openai/v1` },
    );
    const key = await LlmProviderApiKeyModel.findById(created.id);
    if (!key) throw new Error("Missing test Azure connection");
    await linkDeployments(key, [
      ["team-image", "MAI-Image-2.6"],
      ["team-stt", "whisper"],
      ["team-flux", "FLUX-1.1-pro"],
    ]);
    ({ value: virtualKey } = await VirtualApiKeyModel.create({
      name: "azure-media",
      organizationId: agent.organizationId,
      providerApiKeys: [{ provider: "azure", providerApiKeyId: key.id }],
      ...accessGrants("org"),
    }));
  });

  afterEach(async () => {
    await app.close();
  });

  test("sends a FLUX deployment to its Black Forest Labs route, named by model family", async () => {
    const requests: { url: string; apiKey: string | null; body: unknown }[] =
      [];
    server.use(
      http.post(
        `${RESOURCE}/providers/blackforestlabs/v1/flux-pro-1.1`,
        async ({ request }) => {
          requests.push({
            url: request.url,
            apiKey: request.headers.get("api-key"),
            body: await request.json(),
          });
          return HttpResponse.json({
            created: 1,
            data: [{ b64_json: "Zmx1eA==" }],
            request_meta: { cost: 4, output_mp: 1, total_pixels: 1048576 },
          });
        },
      ),
    );

    const response = await app.inject({
      method: "POST",
      url: "/v1/azure/images/generations",
      remoteAddress: "203.0.113.5",
      headers: { authorization: `Bearer ${virtualKey}` },
      payload: { model: "team-flux", prompt: "A red bicycle.", n: 1 },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data[0].b64_json).toBe("Zmx1eA==");
    expect(requests).toEqual([
      {
        url: `${RESOURCE}/providers/blackforestlabs/v1/flux-pro-1.1?api-version=preview`,
        apiKey: "azure-key",
        // The deployment, not the model family, goes in the body.
        body: expect.objectContaining({
          model: "team-flux",
          prompt: "A red bicycle.",
        }),
      },
    ]);
    const [interaction] = await InteractionModel.getAllInteractionsForProfile(
      agent.id,
    );
    expect(interaction).toMatchObject({
      type: "azure:images",
      model: "team-flux",
    });
  });

  test("sends a MAI image deployment to the resource's /mai/v1 route and records its usage", async () => {
    const requests: { apiKey: string | null; body: unknown }[] = [];
    server.use(
      http.post(
        `${RESOURCE}/mai/v1/images/generations`,
        async ({ request }) => {
          requests.push({
            apiKey: request.headers.get("api-key"),
            body: await request.json(),
          });
          return HttpResponse.json({
            created: 1,
            data: [{ b64_json: "aW1hZ2U=" }],
            model: "MAI-Image-2.6",
            // MAI's own usage fields, not OpenAI's.
            usage: {
              num_input_text_tokens: 5,
              num_input_image_tokens: 0,
              num_output_tokens: 1024,
            },
          });
        },
      ),
    );

    const response = await app.inject({
      method: "POST",
      url: "/v1/azure/images/generations",
      remoteAddress: "203.0.113.5",
      headers: { authorization: `Bearer ${virtualKey}` },
      payload: { model: "team-image", prompt: "A red bicycle." },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data[0].b64_json).toBe("aW1hZ2U=");
    expect(requests).toEqual([
      {
        apiKey: "azure-key",
        body: expect.objectContaining({
          model: "team-image",
          prompt: "A red bicycle.",
        }),
      },
    ]);
    const [interaction] = await InteractionModel.getAllInteractionsForProfile(
      agent.id,
    );
    expect(interaction).toMatchObject({
      type: "azure:images",
      model: "team-image",
      inputTokens: 5,
      outputTokens: 1024,
    });
  });

  test("sends a Whisper deployment to the classic deployment route on a v1 base URL", async () => {
    const requests: { apiKey: string | null; url: URL }[] = [];
    server.use(
      http.post(
        `${RESOURCE}/openai/deployments/team-stt/audio/transcriptions`,
        ({ request }) => {
          requests.push({
            apiKey: request.headers.get("api-key"),
            url: new URL(request.url),
          });
          return HttpResponse.json({ text: "Refund my double charge." });
        },
      ),
    );
    const form = new FormData();
    form.append("model", "team-stt");
    form.append(
      "file",
      new File([new Uint8Array(silentWav())], "a.wav", { type: "audio/wav" }),
    );
    const multipart = new Request("http://localhost", {
      method: "POST",
      body: form,
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/azure/audio/transcriptions",
      remoteAddress: "203.0.113.5",
      headers: {
        authorization: `Bearer ${virtualKey}`,
        "content-type": multipart.headers.get("content-type") ?? "",
      },
      payload: Buffer.from(await multipart.arrayBuffer()),
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      text: "Refund my double charge.",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0].apiKey).toBe("azure-key");
    expect(requests[0].url.searchParams.get("api-version")).toBe(
      config.llm.azure.apiVersion,
    );
  });
});

async function linkDeployments(
  key: NonNullable<Awaited<ReturnType<typeof LlmProviderApiKeyModel.findById>>>,
  deployments: Array<[alias: string, backingModel: string]>,
) {
  const models = await Promise.all(
    deployments.map(async ([alias, backingModel]) => {
      const evidence = azureModelEvidence({
        underlyingModelName: backingModel,
        source: "deployment",
      });
      if (!evidence) throw new Error(`No evidence for ${backingModel}`);
      const model = await ModelModel.upsert({
        externalId: `azure/${alias}`,
        provider: "azure",
        modelId: alias,
        inputModalities: ["text"],
        outputModalities: evidence.kind === "image" ? ["image"] : ["text"],
        lastSyncedAt: new Date(),
      });
      return {
        id: model.id,
        modelId: alias,
        azureCapabilities: {
          ...evidence,
          configurationHash: azureCapabilityConfigurationHash(key),
        },
      };
    }),
  );
  await LlmProviderApiKeyModelLinkModel.syncModelsForApiKey(
    key.id,
    models,
    "azure",
  );
}

/** One second of 16 kHz mono 16-bit silence. */
function silentWav(): Uint8Array {
  const samples = 16_000;
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write("WAVEfmt ", 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(16_000, 24);
  buffer.writeUInt32LE(32_000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(samples * 2, 40);
  return new Uint8Array(buffer);
}
