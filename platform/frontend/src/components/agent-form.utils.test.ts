// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  accountPairToSave,
  normalizeSuggestedPrompts,
  shouldOfferAppCatalogs,
  shouldShowDescriptionField,
} from "./agent-form.utils";

describe("shouldShowDescriptionField", () => {
  it("hides descriptions for built-in types", () => {
    expect(
      shouldShowDescriptionField({ agentType: "agent", isBuiltIn: true }),
    ).toBe(false);
  });
});

describe("normalizeSuggestedPrompts", () => {
  it("uses summaryTitle as prompt when prompt is empty", () => {
    const result = normalizeSuggestedPrompts([
      { summaryTitle: "Check my cluster", prompt: "" },
    ]);
    expect(result).toEqual([
      { summaryTitle: "Check my cluster", prompt: "Check my cluster" },
    ]);
  });

  it("preserves explicit prompt when both fields are set", () => {
    const result = normalizeSuggestedPrompts([
      { summaryTitle: "Hello", prompt: "Say hello to me" },
    ]);
    expect(result).toEqual([
      { summaryTitle: "Hello", prompt: "Say hello to me" },
    ]);
  });

  it("discards entries when both fields are empty", () => {
    const result = normalizeSuggestedPrompts([
      { summaryTitle: "", prompt: "" },
      { summaryTitle: "  ", prompt: "  " },
    ]);
    expect(result).toEqual([]);
  });

  it("trims whitespace from both fields", () => {
    const result = normalizeSuggestedPrompts([
      { summaryTitle: "  Draw something  ", prompt: "  Please draw  " },
    ]);
    expect(result).toEqual([
      { summaryTitle: "Draw something", prompt: "Please draw" },
    ]);
  });
});

describe("shouldOfferAppCatalogs", () => {
  it("offers owned Apps to a chat agent (renders inline from the __open tool)", () => {
    expect(shouldOfferAppCatalogs("agent")).toBe(true);
  });

  it("offers owned Apps to an MCP gateway (exposes the tool to a connected client)", () => {
    expect(shouldOfferAppCatalogs("mcp_gateway")).toBe(true);
  });

  it("does not offer Apps to an LLM proxy (no app-render surface)", () => {
    expect(shouldOfferAppCatalogs("llm_proxy")).toBe(false);
  });
});

describe("accountPairToSave", () => {
  it("sends the form's own connection and model where the runtime fixes nothing", () => {
    expect(
      accountPairToSave({ llmApiKeyId: "key-1", modelId: "m-1", fixed: null }),
    ).toEqual({ llmApiKeyId: "key-1", modelId: "m-1" });
    expect(
      accountPairToSave({ llmApiKeyId: null, modelId: null, fixed: null }),
    ).toEqual({ llmApiKeyId: null, modelId: null });
  });

  it("clears a company connection and its model no run uses any more", () => {
    expect(
      accountPairToSave({
        llmApiKeyId: "key-1",
        modelId: "m-1",
        fixed: null,
        companyPairUnused: true,
      }),
    ).toEqual({ llmApiKeyId: null, modelId: null });
  });

  it("sends nothing where the runtime fixes the connection and its model", () => {
    // Whatever the agent itself holds: its own connection stays stored.
    expect(
      accountPairToSave({
        llmApiKeyId: "key-1",
        modelId: "m-1",
        fixed: { modelId: "runtime-model" },
      }),
    ).toEqual({});
    expect(
      accountPairToSave({
        llmApiKeyId: null,
        modelId: null,
        fixed: { modelId: "runtime-model" },
      }),
    ).toEqual({});
  });

  it("sends only the agent's model on a connection the runtime fixes, set or cleared", () => {
    expect(
      accountPairToSave({
        llmApiKeyId: "key-1",
        modelId: "picked-model",
        fixed: { modelId: null },
      }),
    ).toEqual({ modelId: "picked-model" });
    // Left empty, it is each person's to pick.
    expect(
      accountPairToSave({
        llmApiKeyId: "key-1",
        modelId: null,
        fixed: { modelId: null },
      }),
    ).toEqual({ modelId: null });
  });
});
