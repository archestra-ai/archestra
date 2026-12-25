import { http, HttpResponse } from "msw";
import { expect, test } from "vitest";
import { useMswServer } from "@/test/msw";
import type { OpenAi } from "@/types";
import { kimiAdapterFactory } from "./kimi";
import { kimiCodeAdapterFactory } from "./kimi-code";
import { vllmAdapterFactory } from "./vllm";
import { xaiAdapterFactory, xaiOpenAiUsageAdapterFactory } from "./xai";

const server = useMswServer();
const baseUrl = "https://provider.example/v1";

test.each([
  { name: "Kimi", adapter: kimiAdapterFactory, role: "system" },
  { name: "Kimi Code", adapter: kimiCodeAdapterFactory, role: "system" },
  { name: "xAI", adapter: xaiAdapterFactory, role: "system" },
  {
    name: "xAI with OpenAI usage",
    adapter: xaiOpenAiUsageAdapterFactory,
    role: "system",
  },
  { name: "vLLM", adapter: vllmAdapterFactory, role: "developer" },
])(
  "$name sends developer instructions with the $role role",
  async ({ adapter, role }) => {
    const sent: unknown[] = [];
    server.use(
      http.post(`${baseUrl}/chat/completions`, async ({ request }) => {
        const body =
          (await request.json()) as OpenAi.Types.ChatCompletionsRequest;
        sent.push(body);
        return body.stream
          ? HttpResponse.text("data: [DONE]\n\n", {
              headers: { "Content-Type": "text/event-stream" },
            })
          : HttpResponse.json({ choices: [] });
      }),
    );

    const system = { role: "system", content: "Be concise." } as const;
    const developer = {
      role: "developer" as const,
      name: "editor",
      content: [{ type: "text" as const, text: "Use Markdown." }],
    };
    const user = { role: "user", content: "Hello" } as const;
    const model = "test-model";
    const request = { model, messages: [system, developer, user] };
    const client = adapter.createClient("test-key", { baseUrl, source: "api" });
    await adapter.execute(client, request);
    for await (const _chunk of await adapter.executeStream(client, request)) {
      // Consume the upstream response.
    }

    const messages = [system, { ...developer, role }, user];
    expect(sent).toMatchObject([
      { model, messages, stream: false },
      { model, messages, stream: true },
    ]);
    expect(request.messages[1]?.role).toBe("developer");
  },
);
