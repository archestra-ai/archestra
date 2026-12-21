import type { PartialUIMessage } from "../types";
import type { Interaction, InteractionUtils } from "./common";

/**
 * Interaction class for document parse calls (Cohere parse on Azure AI
 * Foundry). A parse has no conversation or tool calls: the page is shown as
 * the user turn and its markdown as the reply.
 */
class ParseInteraction implements InteractionUtils {
  modelName: string;
  private readonly request: {
    document?: { type?: unknown; image_url?: unknown };
  };
  private readonly response: { pages?: unknown };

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
    const document = this.request.document;
    if (typeof document?.image_url === "string") {
      return `Document page: ${document.image_url}`;
    }
    return typeof document?.type === "string"
      ? `Document: ${document.type}`
      : "";
  }

  getLastAssistantResponse(): string {
    if (!Array.isArray(this.response.pages)) return "";
    return this.response.pages
      .map((page: { markdown?: { content?: unknown } }) =>
        typeof page?.markdown?.content === "string"
          ? page.markdown.content
          : "",
      )
      .filter(Boolean)
      .join("\n\n");
  }

  mapToUiMessages(): PartialUIMessage[] {
    const messages: PartialUIMessage[] = [];
    const page = this.getLastUserMessage();
    if (page) {
      messages.push({ role: "user", parts: [{ type: "text", text: page }] });
    }
    const markdown = this.getLastAssistantResponse();
    if (markdown) {
      messages.push({
        role: "assistant",
        parts: [{ type: "text", text: markdown }],
      });
    }
    return messages;
  }
}

export default ParseInteraction;
