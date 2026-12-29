import type { WithoutEncryptedChatUnavailable } from "../../encrypted-chat-content";
import type { PartialUIMessage } from "../types";
import type {
  Interaction,
  InteractionUtils,
  RequestedToolCall,
} from "./common";
import { tryParseJson } from "./json";

type OpenAiResponsesArm = Extract<
  Interaction,
  {
    type:
      | "azure:responses"
      | "github-copilot:responses"
      | "openai:responses"
      | "perplexity:responses"
      | "xai:responses";
  }
>;

// Failed interactions persist `{ error }` in place of a provider response;
// DynamicInteraction handles those before delegating here, so this mapper only
// ever sees a real provider response. The request side of the API type also
// carries a loose read-back arm (a drifted persisted row serializes raw
// instead of 500-ing the list) — narrow to the canonical request shape here;
// every access below is already defensive about the runtime payload.
type OpenAiResponsesInteractionRecord = Omit<
  OpenAiResponsesArm,
  "request" | "response"
> & {
  request: Extract<OpenAiResponsesArm["request"], { model: string }>;
  response: WithoutEncryptedChatUnavailable<
    Exclude<OpenAiResponsesArm["response"], { error: string }>
  >;
};

type OpenAiResponsesOutputItem =
  OpenAiResponsesInteractionRecord["response"]["output"][number];

class OpenAiResponsesInteraction implements InteractionUtils {
  private interaction: OpenAiResponsesInteractionRecord;
  modelName: string;

  constructor(interaction: Interaction) {
    this.interaction = interaction as OpenAiResponsesInteractionRecord;
    this.modelName = interaction.model ?? this.interaction.request.model;
  }

  isLastMessageToolCall(): boolean {
    const items = this.getInputItems();
    const lastItem = items[items.length - 1];
    return isFunctionCallOutputItem(lastItem);
  }

  getLastToolCallId(): string | null {
    const items = this.getInputItems();
    const lastItem = items[items.length - 1];
    return isFunctionCallOutputItem(lastItem) ? lastItem.call_id : null;
  }

  getToolNamesUsed(): string[] {
    const requestedToolNamesByCallId = new Map(
      this.interaction.response.output
        .filter(isResponseFunctionCall)
        .map((item) => [item.call_id, item.name]),
    );

    return this.getInputItems()
      .filter(isFunctionCallOutputItem)
      .flatMap((item) => requestedToolNamesByCallId.get(item.call_id) ?? []);
  }

  getToolCallsRequested(): RequestedToolCall[] {
    // Function calls and custom (freeform) tool calls, such as apply_patch,
    // both carry the call id the tool's result comes back under.
    return this.interaction.response.output.flatMap((item) => {
      const call = item as {
        type?: unknown;
        call_id?: unknown;
        name?: unknown;
      };
      return (call.type === "function_call" ||
        call.type === "custom_tool_call") &&
        typeof call.call_id === "string" &&
        typeof call.name === "string"
        ? [{ id: call.call_id, name: call.name }]
        : [];
    });
  }

  getToolNamesRequested(): string[] {
    return this.interaction.response.output
      .filter(isResponseFunctionCall)
      .map((item) => item.name);
  }

  getLastUserMessage(): string {
    for (const item of [...this.getInputItems()].reverse()) {
      if (isRequestMessage(item) && item.role === "user") {
        return extractInputMessageText(item.content);
      }
    }

    return "";
  }

  getLastAssistantResponse(): string {
    const assistantMessage =
      this.interaction.response.output.find(isResponseMessage);

    if (!assistantMessage) {
      return "";
    }

    return assistantMessage.content
      .flatMap((part) => {
        if (part.type === "output_text") {
          return [part.text];
        }

        if (part.type === "refusal") {
          return [part.refusal];
        }

        return [];
      })
      .join("\n");
  }

  mapToUiMessages(): PartialUIMessage[] {
    const messages: PartialUIMessage[] = [];

    for (const item of this.getInputItems()) {
      if (!isRequestMessage(item)) {
        continue;
      }

      messages.push({
        role: responsesRoleToUiMessageRole(item.role),
        parts: [{ type: "text", text: extractInputMessageText(item.content) }],
      });
    }

    for (const item of this.interaction.response.output) {
      if (isResponseMessage(item)) {
        const text = item.content
          .flatMap((part) => {
            if (part.type === "output_text") {
              return [part.text];
            }

            if (part.type === "refusal") {
              return [part.refusal];
            }

            return [];
          })
          .join("\n");

        messages.push({
          role: "assistant",
          parts: [{ type: "text", text }],
        });
      }

      if (isResponseFunctionCall(item)) {
        messages.push({
          role: "assistant",
          parts: [
            {
              type: "dynamic-tool",
              toolName: item.name,
              toolCallId: item.call_id,
              state: "input-available",
              input: tryParseJson(item.arguments),
            },
          ],
        });
      }
    }

    return messages;
  }

  /**
   * The request's input items. A plain-string `input` (what most SDK calls
   * and curl send) is one user message.
   */
  private getInputItems(): unknown[] {
    const input = this.interaction.request.input as unknown;
    if (typeof input === "string")
      return input ? [{ role: "user", content: input }] : [];
    return Array.isArray(input) ? input : [];
  }
}

export default OpenAiResponsesInteraction;

// `type` is optional on Responses input messages — it defaults to "message" —
// and the AI SDK omits it, serializing plain turns as bare `{role, content}`.
// Requiring the tag dropped every SDK-sent message on the floor, so the logs
// rendered "No message" with an empty conversation. Key off `role` instead and
// only reject items that tag themselves as something else (function_call,
// function_call_output, reasoning).
function isRequestMessage(
  item: unknown,
): item is { type?: "message"; role: string; content: unknown } {
  if (!item || typeof item !== "object" || !("role" in item)) {
    return false;
  }
  const type = (item as { type?: unknown }).type;
  return type === undefined || type === "message";
}

// Mirrors the chat-completions mapper: instruction turns render as the "System
// Prompt" block rather than as a user message.
function responsesRoleToUiMessageRole(role: string): PartialUIMessage["role"] {
  if (role === "assistant") {
    return "assistant";
  }
  if (role === "system" || role === "developer") {
    return "system";
  }
  return "user";
}

function isFunctionCallOutputItem(
  item: unknown,
): item is { type: "function_call_output"; call_id: string } {
  return (
    !!item &&
    typeof item === "object" &&
    "type" in item &&
    item.type === "function_call_output"
  );
}

function isResponseMessage(
  item: OpenAiResponsesOutputItem,
): item is Extract<OpenAiResponsesOutputItem, { type: "message" }> {
  return item.type === "message";
}

function isResponseFunctionCall(
  item: OpenAiResponsesOutputItem,
): item is Extract<OpenAiResponsesOutputItem, { type: "function_call" }> {
  return item.type === "function_call";
}

function extractInputMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }

  if (!Array.isArray(content)) {
    return "";
  }

  return content
    .flatMap((part) => {
      if (!part || typeof part !== "object" || !("type" in part)) {
        return [];
      }

      if (part.type === "input_text" && "text" in part) {
        return typeof part.text === "string" ? [part.text] : [];
      }

      if (part.type === "output_text" && "text" in part) {
        return typeof part.text === "string" ? [part.text] : [];
      }

      return [];
    })
    .join("\n");
}
