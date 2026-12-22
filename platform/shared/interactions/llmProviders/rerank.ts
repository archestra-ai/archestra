import type { PartialUIMessage } from "../types";
import type { Interaction, InteractionUtils } from "./common";

/**
 * Interaction class for rerank calls (Cohere rerank on Azure AI Foundry). A
 * rerank has no conversation or tool calls: the query is shown as the user
 * turn and the ranking as the reply, one line per document with its score.
 */
class RerankInteraction implements InteractionUtils {
  modelName: string;
  private readonly request: { query?: unknown; documents?: unknown };
  private readonly response: { results?: unknown };

  constructor(interaction: Interaction) {
    this.modelName = interaction.model ?? "unknown";
    this.request = (interaction.request ?? {}) as typeof this.request;
    this.response = (interaction.response ?? {}) as typeof this.response;
  }

  isLastMessageToolCall(): boolean {
    return false;
  }

  getLastToolCallId(): string | null {
    return null;
  }

  getToolNamesUsed(): string[] {
    return [];
  }

  getToolNamesRequested(): string[] {
    return [];
  }

  getLastUserMessage(): string {
    return typeof this.request.query === "string" ? this.request.query : "";
  }

  getLastAssistantResponse(): string {
    if (!Array.isArray(this.response.results)) return "";
    const documents = Array.isArray(this.request.documents)
      ? this.request.documents
      : [];
    return this.response.results
      .map((result: { index?: unknown; relevance_score?: unknown }) => {
        const index = typeof result.index === "number" ? result.index : -1;
        const score =
          typeof result.relevance_score === "number"
            ? result.relevance_score.toFixed(3)
            : "?";
        const document = documents[index];
        const text =
          typeof document === "string" ? `: ${truncate(document, 80)}` : "";
        return `#${index} (${score})${text}`;
      })
      .join("\n");
  }

  mapToUiMessages(): PartialUIMessage[] {
    const messages: PartialUIMessage[] = [];
    const query = this.getLastUserMessage();
    if (query) {
      messages.push({ role: "user", parts: [{ type: "text", text: query }] });
    }
    const ranking = this.getLastAssistantResponse();
    if (ranking) {
      messages.push({
        role: "assistant",
        parts: [{ type: "text", text: ranking }],
      });
    }
    return messages;
  }
}

export default RerankInteraction;

function truncate(text: string, length: number): string {
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}
