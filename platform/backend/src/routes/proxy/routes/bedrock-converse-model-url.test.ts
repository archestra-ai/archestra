/**
 * The AWS SDKs call Converse at `/model/{modelId}/converse` and
 * `/model/{modelId}/converse-stream` under the endpoint they are given. With
 * the proxy's default-agent URL as that endpoint, those paths must route too,
 * not only under `/:agentId/`.
 */

import { vi } from "vitest";
import { createFastifyInstance } from "@/fastify-instance";
import { InteractionModel, ModelModel } from "@/models";
import { afterEach, describe, expect, test } from "@/test";
import { makePassthroughCredential } from "@/test/llm-proxy-credentials";
import { bedrockAdapterFactory } from "../adapters/bedrock";
import bedrockProxyRoutes from "./bedrock";

const MODEL_ID = "us.amazon.nova-lite-v1:0";

describe("Bedrock Converse with the model in the URL, default agent", () => {
  afterEach(() => vi.restoreAllMocks());

  test.for([false, true])(
    "routes the AWS SDK path and logs the call (streaming: %s)",
    async (streaming, { makeAgent, makeUser, makeMember }) => {
      const modelIds: string[] = [];
      vi.spyOn(bedrockAdapterFactory, "createClient").mockReturnValue({
        converse: async (modelId: string) => {
          modelIds.push(modelId);
          return {
            $metadata: { requestId: "req-1" },
            output: {
              message: { role: "assistant", content: [{ text: "pong" }] },
            },
            stopReason: "end_turn",
            usage: { inputTokens: 6, outputTokens: 3 },
          };
        },
        converseStream: async (modelId: string) => {
          modelIds.push(modelId);
          return (async function* () {
            yield { messageStart: { role: "assistant" } };
            yield {
              contentBlockDelta: {
                contentBlockIndex: 0,
                delta: { text: "pong" },
              },
            };
            yield { contentBlockStop: { contentBlockIndex: 0 } };
            yield { messageStop: { stopReason: "end_turn" } };
            yield { metadata: { usage: { inputTokens: 6, outputTokens: 3 } } };
          })();
        },
      } as never);
      await ModelModel.upsert({
        externalId: `bedrock/${MODEL_ID}`,
        provider: "bedrock",
        modelId: MODEL_ID,
        inputModalities: ["text"],
        outputModalities: ["text"],
        lastSyncedAt: new Date(),
      });
      const agent = await makeAgent({
        agentType: "llm_proxy",
        isDefault: true,
      });
      const owner = await makeUser();
      await makeMember(owner.id, agent.organizationId);
      const app = createFastifyInstance();
      await app.register(bedrockProxyRoutes);

      try {
        const response = await app.inject({
          method: "POST",
          url: `/v1/bedrock/model/${encodeURIComponent(MODEL_ID)}/${streaming ? "converse-stream" : "converse"}`,
          headers: {
            "content-type": "application/json",
            authorization: "Bearer test-key",
            "x-archestra-virtual-key": await makePassthroughCredential({
              organizationId: agent.organizationId,
              ownerId: owner.id,
            }),
          },
          payload: {
            messages: [{ role: "user", content: [{ text: "Say pong." }] }],
          },
        });

        expect(response.statusCode, response.body).toBe(200);
        if (!streaming) {
          expect(response.json().output.message.content).toEqual([
            { text: "pong" },
          ]);
        }
        expect(modelIds).toEqual([MODEL_ID]);
        const [interaction] =
          await InteractionModel.getAllInteractionsForProfile(agent.id);
        expect(interaction).toMatchObject({
          model: MODEL_ID,
          inputTokens: 6,
          outputTokens: 3,
        });
      } finally {
        await app.close();
      }
    },
  );
});
