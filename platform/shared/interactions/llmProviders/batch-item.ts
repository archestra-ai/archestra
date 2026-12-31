import type { PartialUIMessage } from "../types";
import type { Interaction, InteractionUtils } from "./common";

/** One item of a provider batch: logged by its identity and outcome, without content. */
export default class BatchItemInteraction implements InteractionUtils {
  readonly modelName: string;
  private readonly request: { batch_id?: string; custom_id?: string };
  private readonly response: { status?: string; error?: unknown };
  constructor(interaction: Interaction) {
    this.modelName = interaction.model ?? "unknown";
    this.request = interaction.request as typeof this.request;
    this.response = interaction.response as typeof this.response;
  }
  isLastMessageToolCall() {
    return false;
  }
  getLastToolCallId() {
    return null;
  }
  getToolNamesUsed() {
    return [];
  }
  getToolNamesRequested() {
    return [];
  }
  getLastUserMessage() {
    return `Batch item ${this.request.custom_id ?? "?"} of ${this.request.batch_id ?? "?"}`;
  }
  getLastAssistantResponse() {
    if (this.response.error)
      return typeof this.response.error === "string"
        ? `Failed: ${this.response.error}`
        : "Failed.";
    return "Succeeded. Batch item content is not stored.";
  }
  mapToUiMessages(): PartialUIMessage[] {
    return [
      {
        role: "user",
        parts: [{ type: "text", text: this.getLastUserMessage() }],
      },
      {
        role: "assistant",
        parts: [{ type: "text", text: this.getLastAssistantResponse() }],
      },
    ];
  }
}
