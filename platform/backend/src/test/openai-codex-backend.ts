import { HttpResponse } from "msw";

/** An output item of an OpenAI Responses answer, as the Codex backend streams it. */
export type CodexOutputItem =
  | { type: "message"; id: string; text: string }
  | {
      type: "function_call";
      id: string;
      callId: string;
      name: string;
      arguments: string;
    }
  | { type: "reasoning"; id: string; encryptedContent: string };

/**
 * The streamed answer of a ChatGPT subscription's Codex backend (the OpenAI
 * Responses events): each item added, its text, and done, then the response
 * completed with `usage`.
 */
export function codexStreamResponse(params: {
  model: string;
  output: CodexOutputItem[];
  usage?: { input_tokens: number; output_tokens: number };
}): HttpResponse<string> {
  const items = params.output.map(wireItem);
  const response = {
    id: "resp_test",
    object: "response",
    created_at: 1,
    model: params.model,
    status: "completed",
    output: items,
    usage: params.usage ?? { input_tokens: 10, output_tokens: 5 },
  };
  const events: Array<Record<string, unknown>> = [
    {
      type: "response.created",
      response: { ...response, status: "in_progress", output: [] },
    },
  ];
  items.forEach((item, outputIndex) => {
    events.push({
      type: "response.output_item.added",
      output_index: outputIndex,
      item:
        item.type === "message"
          ? { ...item, content: [] }
          : item.type === "function_call"
            ? { ...item, arguments: "" }
            : item,
    });
    if (item.type === "message") {
      events.push({
        type: "response.output_text.delta",
        item_id: item.id,
        output_index: outputIndex,
        content_index: 0,
        delta: item.content[0].text,
      });
    }
    events.push({
      type: "response.output_item.done",
      output_index: outputIndex,
      item,
    });
  });
  events.push({ type: "response.completed", response });
  return new HttpResponse(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function wireItem(item: CodexOutputItem) {
  switch (item.type) {
    case "message":
      return {
        type: "message" as const,
        id: item.id,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: item.text, annotations: [] }],
      };
    case "function_call":
      return {
        type: "function_call" as const,
        id: item.id,
        call_id: item.callId,
        name: item.name,
        arguments: item.arguments,
        status: "completed",
      };
    case "reasoning":
      return {
        type: "reasoning" as const,
        id: item.id,
        encrypted_content: item.encryptedContent,
        summary: [],
      };
  }
}
