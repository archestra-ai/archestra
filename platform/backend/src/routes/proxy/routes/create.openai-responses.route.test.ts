import { expect, test, vi } from "vitest";
import { createFastifyInstance } from "@/fastify-instance";
import { openAiResponsesAdapterFactory } from "../adapters/openai-responses";
import openAiProxyRoutes from "./openai";

test.each(["function_call_output", "custom_tool_call_output"])(
  "returns a client error for a %s without a call ID before contacting a provider",
  async (type) => {
    const app = createFastifyInstance();
    const createClient = vi.spyOn(
      openAiResponsesAdapterFactory,
      "createClient",
    );
    try {
      await app.register(openAiProxyRoutes);
      for (const path of [
        "/v1/openai/responses",
        "/v1/openai/responses/compact",
        "/v1/openai/00000000-0000-4000-8000-000000000001/responses",
      ]) {
        for (const callId of [undefined, null, 42, ""]) {
          const response = await app.inject({
            method: "POST",
            url: path,
            headers: { authorization: "Bearer synthetic-local-key" },
            payload: {
              model: "gpt-5.5",
              input: [
                { type, call_id: callId, output: "Synthetic tool output" },
              ],
            },
          });
          expect(response.statusCode, response.body).toBe(400);
          expect(response.json().error).toMatchObject({
            message: expect.stringContaining("call_id"),
            type: "api_validation_error",
          });
        }
      }
      expect(createClient).not.toHaveBeenCalled();
    } finally {
      createClient.mockRestore();
      await app.close();
    }
  },
);
