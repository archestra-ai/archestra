import { TOOL_LOAD_SKILL_FULL_NAME } from "@archestra/shared";
import { InvalidToolInputError, NoSuchToolError, type UIMessage } from "ai";
import { describe, vi } from "vitest";
import { MIN_IMAGE_ATTACHMENT_SIZE } from "@/agents/incoming-email/constants";
import { REPEAT_CALL_TERMINATION_CEILING } from "@/clients/tool-call-repeat-tracker";
import ModelModel from "@/models/model";
import { fileStore } from "@/skills-sandbox/file-store";
import { expect, test } from "@/test";
import { ensureAutoRouter } from "@/test/auto-routing";
import type { A2AAttachment } from "@/types/a2a-attachment";
import {
  buildUserContent,
  createLiveSubagentToolCallEmitter,
  emitSubagentToolCalls,
  executeA2AMessage,
} from "./a2a-executor";
import type { StageResult } from "./a2a/stage-attachments";
import { TOOL_DENIAL_INSTRUCTION } from "./agent-system-prompt";
import { GeneratedImageSink } from "./generated-images";

const {
  mockStreamText,
  mockGetChatMcpTools,
  mockCreateLLMModelForAgent,
  mockResolveForkParentSelection,
  mockBuildSkillCatalogPrompt,
  mockListAccessibleCatalogSkills,
} = vi.hoisted(() => ({
  mockStreamText: vi.fn(),
  mockGetChatMcpTools: vi.fn(),
  mockCreateLLMModelForAgent: vi.fn(),
  mockResolveForkParentSelection: vi.fn(),
  mockBuildSkillCatalogPrompt: vi.fn(),
  mockListAccessibleCatalogSkills: vi.fn(),
}));

vi.mock("ai", async () => {
  const actual = await vi.importActual<typeof import("ai")>("ai");
  return {
    ...actual,
    streamText: (...args: unknown[]) => mockStreamText(...args),
    stepCountIs: vi.fn(() => undefined),
  };
});

vi.mock("@/clients/chat-mcp-client", () => ({
  closeChatMcpClient: vi.fn(),
  getChatMcpTools: (...args: unknown[]) => mockGetChatMcpTools(...args),
}));

vi.mock("@/clients/llm-client", () => ({
  createLLMModelForAgent: (...args: unknown[]) =>
    mockCreateLLMModelForAgent(...args),
}));

vi.mock("@/utils/llm-resolution", async () => {
  const actual = await vi.importActual<typeof import("@/utils/llm-resolution")>(
    "@/utils/llm-resolution",
  );
  return {
    ...actual,
    resolveForkParentSelection: (...args: unknown[]) =>
      mockResolveForkParentSelection(...args),
  };
});

vi.mock("@/features/browser-stream/services/browser-stream.feature", () => ({
  browserStreamFeature: {
    isEnabled: vi.fn().mockReturnValue(false),
    closeTab: vi.fn(),
  },
}));

vi.mock("@/clients/mcp-client", () => ({
  default: { closeAgentSession: vi.fn() },
}));

vi.mock("@/skills/skill-catalog-prompt", () => ({
  buildSkillCatalogPrompt: (...args: unknown[]) =>
    mockBuildSkillCatalogPrompt(...args),
  listAccessibleCatalogSkills: (...args: unknown[]) =>
    mockListAccessibleCatalogSkills(...args),
}));

// Base64 string large enough to pass the MIN_IMAGE_ATTACHMENT_SIZE (2KB) filter.
// 2732 base64 chars → ~2048 decoded bytes.
const VALID_IMAGE_BASE64 = "A".repeat(2732);

// runAgentStream probes `fullStream` before committing the attempt; yield a
// renderable event so a mocked streamText result commits on the first attempt.
function renderableFullStream(): AsyncIterable<{ type: string }> {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "text-delta" };
      yield { type: "finish", finishReason: "stop" };
    },
  };
}

describe("buildUserContent", () => {
  // gemini passes file parts through unchanged, so kept attachments surface as
  // `file` content parts with their original mediaType — the simplest provider
  // to assert which attachments survived.
  const geminiOpts = (ingestibleMimeTypes: Set<string>) => ({
    provider: "gemini" as const,
    anthropicNativeEndpoint: false,
    ingestibleMimeTypes,
  });
  const PDF_AND_IMAGES = new Set([
    "application/pdf",
    "image/png",
    "image/jpeg",
    "image/jpg",
    "image/gif",
    "image/webp",
    "image/svg+xml",
  ]);

  // Returns the mediaTypes of all `file` content parts produced.
  function fileMediaTypes(content: unknown): string[] {
    if (!Array.isArray(content)) {
      return [];
    }
    return content
      .filter(
        (p): p is { type: "file"; mediaType: string } =>
          typeof p === "object" &&
          p !== null &&
          (p as { type?: unknown }).type === "file",
      )
      .map((p) => p.mediaType);
  }

  test("returns null content when no attachments are provided", async () => {
    const { content, note } = await buildUserContent(
      "Hello",
      undefined,
      geminiOpts(PDF_AND_IMAGES),
    );
    expect(content).toBeNull();
    expect(note).toBe("");
  });

  test("returns null content when attachments array is empty", async () => {
    const { content, note } = await buildUserContent(
      "Hello",
      [],
      geminiOpts(PDF_AND_IMAGES),
    );
    expect(content).toBeNull();
    expect(note).toBe("");
  });

  test("keeps a PDF when the model can read it", async () => {
    const attachments: A2AAttachment[] = [
      {
        contentType: "application/pdf",
        contentBase64: "JVBERi0xLjQ=",
        name: "doc.pdf",
      },
    ];

    const { content, note } = await buildUserContent(
      "Summarize this",
      attachments,
      geminiOpts(PDF_AND_IMAGES),
    );

    expect(fileMediaTypes(content)).toContain("application/pdf");
    expect(note).toBe("");
  });

  test("drops a non-image the model cannot read and names it in the note", async () => {
    const attachments: A2AAttachment[] = [
      {
        contentType:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        contentBase64: "AAAA",
        name: "report.docx",
      },
    ];

    const { content, note } = await buildUserContent(
      "Read this",
      attachments,
      // Model reads PDFs/images but not docx.
      geminiOpts(PDF_AND_IMAGES),
    );

    expect(content).toBeNull();
    expect(note).toContain("report.docx");
  });

  test("attributes an unreadable file to the missing sandbox when the credential cannot have one", async () => {
    const attachments: A2AAttachment[] = [
      {
        contentType: "application/zip",
        contentBase64: "AAAA",
        name: "bundle.zip",
      },
    ];

    const withoutSandbox = await buildUserContent("Read this", attachments, {
      ...geminiOpts(PDF_AND_IMAGES),
      credentialHasNoSandbox: true,
    });
    const regular = await buildUserContent(
      "Read this",
      attachments,
      geminiOpts(PDF_AND_IMAGES),
    );

    expect(withoutSandbox.rejected).toEqual([
      { name: "bundle.zip", reason: "credential_has_no_sandbox" },
    ]);
    expect(regular.rejected).toEqual([
      { name: "bundle.zip", reason: "unsupported_type" },
    ]);
  });

  test("keeps the original reason for a file no sandbox would accept", async () => {
    const { rejected } = await buildUserContent(
      "Read this",
      [
        {
          contentType: "application/zip",
          contentBase64: "AAAAAAAA",
          name: "huge.zip",
        },
      ],
      {
        ...geminiOpts(PDF_AND_IMAGES),
        sandboxByteLimit: 3,
        credentialHasNoSandbox: true,
      },
    );

    expect(rejected).toEqual([
      { name: "huge.zip", reason: "unsupported_type" },
    ]);
  });

  test("keeps images regardless of the readable mime set, including image/jpg", async () => {
    const attachments: A2AAttachment[] = [
      {
        contentType: "image/png",
        contentBase64: VALID_IMAGE_BASE64,
        name: "a.png",
      },
      {
        // Non-standard mime that is NOT in the model-readable set; images must
        // still pass via the broad image/* check.
        contentType: "image/jpg",
        contentBase64: VALID_IMAGE_BASE64,
        name: "b.jpg",
      },
    ];

    const { content, note } = await buildUserContent(
      "Describe",
      attachments,
      // Deliberately omit image/jpg from the readable set.
      geminiOpts(new Set(["application/pdf"])),
    );

    const mediaTypes = fileMediaTypes(content);
    expect(mediaTypes).toContain("image/png");
    expect(mediaTypes).toContain("image/jpg");
    expect(note).toBe("");
  });

  test("keeps readable attachments and notes unreadable ones in a mixed set", async () => {
    const attachments: A2AAttachment[] = [
      {
        contentType: "application/pdf",
        contentBase64: "JVBERi0xLjQ=",
        name: "doc.pdf",
      },
      {
        contentType: "image/png",
        contentBase64: VALID_IMAGE_BASE64,
        name: "photo.png",
      },
      {
        contentType:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        contentBase64: "AAAA",
        name: "report.docx",
      },
    ];

    const { content, note } = await buildUserContent(
      "Check this",
      attachments,
      geminiOpts(PDF_AND_IMAGES),
    );

    const mediaTypes = fileMediaTypes(content);
    expect(mediaTypes).toContain("application/pdf");
    expect(mediaTypes).toContain("image/png");
    expect(note).toContain("report.docx");
    // The note travels on the kept turn's text part too.
    const textPart = (content as { type: string; text?: string }[]).find(
      (p) => p.type === "text",
    );
    expect(textPart?.text).toContain("Check this");
    expect(textPart?.text).toContain("report.docx");
  });

  test("surfaces an unreadable attachment that has no filename", async () => {
    const attachments: A2AAttachment[] = [
      {
        contentType:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        contentBase64: "AAAA",
      },
    ];

    const { note } = await buildUserContent(
      "Hello",
      attachments,
      geminiOpts(PDF_AND_IMAGES),
    );

    // No filename, but the unreadable attachment is still surfaced (not dropped).
    expect(note).not.toBe("");
  });

  test("defaults a missing content type instead of crashing the classifier", async () => {
    // An attachment can reach buildUserContent without a content type if an
    // upstream ingestion path's `as string` cast is ever exercised with an
    // undefined value. It must be normalized to a safe default rather than throw
    // on the `image/` prefix check (or produce a `data:undefined;...` URL).
    const attachments: A2AAttachment[] = [
      {
        contentType: undefined as unknown as string,
        contentBase64: "QUJD",
        name: "mystery.bin",
      },
    ];

    const { content } = await buildUserContent(
      "Inspect",
      attachments,
      // Make the defaulted octet-stream readable so the normalized attachment is
      // kept and its resolved mediaType is observable.
      geminiOpts(new Set(["application/octet-stream"])),
    );

    expect(fileMediaTypes(content)).toContain("application/octet-stream");
  });

  test("filters out tiny image attachments below MIN_IMAGE_ATTACHMENT_SIZE", async () => {
    // ~988 decoded bytes (below the 2KB threshold), like broken inline refs.
    const tinyBase64 = "A".repeat(1317);
    const validBase64 = "B".repeat(2732);

    const attachments: A2AAttachment[] = [
      {
        contentType: "image/png",
        contentBase64: tinyBase64,
        name: "broken-inline-ref.png",
      },
      {
        contentType: "image/jpeg",
        contentBase64: validBase64,
        name: "real-photo.jpg",
      },
    ];

    const { content, note } = await buildUserContent(
      "Check this",
      attachments,
      geminiOpts(PDF_AND_IMAGES),
    );

    expect(fileMediaTypes(content)).toEqual(["image/jpeg"]);
    expect(note).toContain("broken-inline-ref.png");
  });

  test("returns null content when all images are below minimum size", async () => {
    const attachments: A2AAttachment[] = [
      {
        contentType: "image/png",
        contentBase64: "A".repeat(100), // ~75 bytes
        name: "tiny.png",
      },
    ];

    const { content, note } = await buildUserContent(
      "Hello",
      attachments,
      geminiOpts(PDF_AND_IMAGES),
    );

    expect(content).toBeNull();
    expect(note).toContain("tiny.png");
  });

  test("does not filter images at or above the minimum size threshold", async () => {
    // 2048 bytes = MIN_IMAGE_ATTACHMENT_SIZE → base64 length 2731 chars.
    const thresholdBase64 = "C".repeat(2731);
    expect(Math.ceil((2731 * 3) / 4)).toBeGreaterThanOrEqual(
      MIN_IMAGE_ATTACHMENT_SIZE,
    );

    const attachments: A2AAttachment[] = [
      {
        contentType: "image/png",
        contentBase64: thresholdBase64,
        name: "threshold.png",
      },
    ];

    const { content } = await buildUserContent(
      "Test",
      attachments,
      geminiOpts(PDF_AND_IMAGES),
    );

    expect(fileMediaTypes(content)).toEqual(["image/png"]);
  });

  // Concatenated text of all `text` content parts (gemini decode-and-inlines
  // text documents, so an inlined doc's bytes land here rather than as a file).
  function allText(content: unknown): string {
    if (!Array.isArray(content)) {
      return "";
    }
    return content
      .filter(
        (p): p is { type: "text"; text: string } =>
          typeof p === "object" &&
          p !== null &&
          (p as { type?: unknown }).type === "text",
      )
      .map((p) => p.text)
      .join("");
  }

  function recordingStager(results: StageResult[]) {
    const calls: A2AAttachment[][] = [];
    return {
      calls,
      fn: async (atts: A2AAttachment[]): Promise<StageResult[]> => {
        calls.push(atts);
        return results;
      },
    };
  }

  describe("readable audio over the inline byte limit", () => {
    const AUDIO = new Set(["audio/mp4"]);
    const voiceClip = (bytes: number): A2AAttachment => ({
      contentType: "audio/mp4",
      contentBase64: Buffer.alloc(bytes, 1).toString("base64"),
      name: "audio_message.m4a",
    });

    test("inlines a voice clip within the limit", async () => {
      const { content, note } = await buildUserContent(
        "Listen",
        [voiceClip(6)],
        { ...geminiOpts(AUDIO), inlineByteLimit: 6 },
      );

      expect(fileMediaTypes(content)).toEqual(["audio/mp4"]);
      expect(note).toBe("");
    });

    test("stages a larger voice clip into the sandbox instead of inlining it", async () => {
      const stager = recordingStager([
        { path: "/home/sandbox/attachments/audio_message.m4a" },
      ]);

      const { content, note } = await buildUserContent(
        "Listen",
        [voiceClip(9)],
        {
          ...geminiOpts(AUDIO),
          inlineByteLimit: 6,
          stageAttachments: stager.fn,
        },
      );

      expect(stager.calls).toHaveLength(1);
      expect(content).toBeNull();
      expect(note).toContain("/home/sandbox/attachments/audio_message.m4a");
    });

    test("names a larger voice clip as too large when no sandbox is available", async () => {
      const { content, note, rejected } = await buildUserContent(
        "Listen",
        [voiceClip(9)],
        { ...geminiOpts(AUDIO), inlineByteLimit: 6 },
      );

      expect(content).toBeNull();
      expect(rejected).toEqual([
        { name: "audio_message.m4a", reason: "too_large_to_inline" },
      ]);
      expect(note).toContain("too large to send to the model");
    });
  });

  test("inlines a small inlineable text type the model does not list as readable", async () => {
    // yaml is not in the readable mime set, but it is inlineable text ≤ 256KB.
    const attachments: A2AAttachment[] = [
      {
        contentType: "application/x-yaml",
        contentBase64: Buffer.from("key: value").toString("base64"),
        name: "config.yaml",
      },
    ];

    const { content, note } = await buildUserContent(
      "Read this",
      attachments,
      geminiOpts(PDF_AND_IMAGES),
    );

    expect(content).not.toBeNull();
    expect(note).toBe("");
    // gemini inlines the decoded text, so the file content reaches the model.
    expect(allText(content)).toContain("key: value");
  });

  test("stages a non-readable binary into the sandbox when one is available", async () => {
    const attachments: A2AAttachment[] = [
      {
        contentType: "application/octet-stream",
        contentBase64: Buffer.from("sqlite-bytes").toString("base64"),
        name: "repair.sqlite",
      },
    ];
    const stager = recordingStager([
      { path: "/home/sandbox/attachments/repair.sqlite" },
    ]);

    const { content, note } = await buildUserContent(
      "Inspect this",
      attachments,
      {
        ...geminiOpts(PDF_AND_IMAGES),
        stageAttachments: stager.fn,
      },
    );

    expect(stager.calls).toHaveLength(1);
    expect(stager.calls[0][0].name).toBe("repair.sqlite");
    expect(content).toBeNull();
    expect(note).toContain("/home/sandbox/attachments/repair.sqlite");
  });

  test("names a non-readable binary in the note when no sandbox is available", async () => {
    const attachments: A2AAttachment[] = [
      {
        contentType: "application/octet-stream",
        contentBase64: Buffer.from("sqlite-bytes").toString("base64"),
        name: "repair.sqlite",
      },
    ];

    const { content, note } = await buildUserContent(
      "Inspect this",
      attachments,
      geminiOpts(PDF_AND_IMAGES),
    );

    expect(content).toBeNull();
    expect(note).toContain("repair.sqlite");
  });

  test("routes oversized inlineable text to the sandbox instead of inlining it", async () => {
    // ~262KB of decoded bytes, over the 256KB inline cap.
    const bigText = "A".repeat(349528);
    const attachments: A2AAttachment[] = [
      { contentType: "text/csv", contentBase64: bigText, name: "big.csv" },
    ];
    const stager = recordingStager([
      { path: "/home/sandbox/attachments/big.csv" },
    ]);

    const { content, note } = await buildUserContent("Analyze", attachments, {
      ...geminiOpts(new Set(["text/csv"])),
      stageAttachments: stager.fn,
    });

    expect(stager.calls).toHaveLength(1);
    expect(content).toBeNull();
    expect(note).toContain("/home/sandbox/attachments/big.csv");
  });

  test("skips oversized inlineable text when no sandbox is available", async () => {
    const bigText = "A".repeat(349528);
    const attachments: A2AAttachment[] = [
      { contentType: "text/csv", contentBase64: bigText, name: "big.csv" },
    ];

    const { content, note } = await buildUserContent(
      "Analyze",
      attachments,
      geminiOpts(new Set(["text/csv"])),
    );

    expect(content).toBeNull();
    expect(note).toContain("big.csv");
  });

  test("does not attempt to stage a file larger than the sandbox limit", async () => {
    const attachments: A2AAttachment[] = [
      {
        contentType: "application/octet-stream",
        contentBase64: Buffer.from("0123456789abcdef").toString("base64"),
        name: "big.bin",
      },
    ];
    const stager = recordingStager([]);

    const { content, note } = await buildUserContent("Inspect", attachments, {
      ...geminiOpts(PDF_AND_IMAGES),
      sandboxByteLimit: 4,
      stageAttachments: stager.fn,
    });

    expect(stager.calls).toHaveLength(0);
    expect(content).toBeNull();
    expect(note).toContain("big.bin");
  });

  test("surfaces a staging failure in the note rather than dropping it silently", async () => {
    const attachments: A2AAttachment[] = [
      {
        contentType: "application/octet-stream",
        contentBase64: Buffer.from("sqlite-bytes").toString("base64"),
        name: "repair.sqlite",
      },
    ];
    const stager = recordingStager([{ error: true }]);

    const { content, note } = await buildUserContent("Inspect", attachments, {
      ...geminiOpts(PDF_AND_IMAGES),
      stageAttachments: stager.fn,
    });

    expect(stager.calls).toHaveLength(1);
    expect(content).toBeNull();
    // The file is named (not silently dropped) but carries no sandbox pointer.
    expect(note).toContain("repair.sqlite");
    expect(note).not.toContain("/home/sandbox");
  });

  test("keeps an image inline and also stages it into the sandbox", async () => {
    const attachments: A2AAttachment[] = [
      {
        contentType: "image/png",
        contentBase64: VALID_IMAGE_BASE64,
        name: "photo.png",
      },
    ];
    const stager = recordingStager([
      { path: "/home/sandbox/attachments/photo.png" },
    ]);

    const { content, note } = await buildUserContent(
      "Post this photo",
      attachments,
      { ...geminiOpts(PDF_AND_IMAGES), stageAttachments: stager.fn },
    );

    expect(fileMediaTypes(content)).toEqual(["image/png"]);
    expect(stager.calls).toEqual([[attachments[0]]]);
    expect(note).toContain(
      '"photo.png" at /home/sandbox/attachments/photo.png',
    );
  });

  test("stages sandbox-only files and images in one batch with pointers for both", async () => {
    const attachments: A2AAttachment[] = [
      {
        contentType: "image/jpeg",
        contentBase64: VALID_IMAGE_BASE64,
        name: "photo.jpg",
      },
      {
        contentType: "application/octet-stream",
        contentBase64: Buffer.from("sqlite-bytes").toString("base64"),
        name: "repair.sqlite",
      },
    ];
    const stager = recordingStager([
      { path: "/home/sandbox/attachments/repair.sqlite" },
      { path: "/home/sandbox/attachments/photo.jpg" },
    ]);

    const { content, note } = await buildUserContent("Inspect", attachments, {
      ...geminiOpts(PDF_AND_IMAGES),
      stageAttachments: stager.fn,
    });

    expect(stager.calls).toHaveLength(1);
    expect(fileMediaTypes(content)).toEqual(["image/jpeg"]);
    expect(note).toContain("/home/sandbox/attachments/repair.sqlite");
    expect(note).toContain("/home/sandbox/attachments/photo.jpg");
  });

  test("does not report an image whose sandbox copy failed — it is still inline", async () => {
    const attachments: A2AAttachment[] = [
      {
        contentType: "image/png",
        contentBase64: VALID_IMAGE_BASE64,
        name: "photo.png",
      },
    ];
    const stager = recordingStager([{ error: true }]);

    const { content, note } = await buildUserContent("Look", attachments, {
      ...geminiOpts(PDF_AND_IMAGES),
      stageAttachments: stager.fn,
    });

    expect(fileMediaTypes(content)).toEqual(["image/png"]);
    expect(note).toBe("");
  });

  test("keeps an image over the sandbox limit inline without staging it", async () => {
    const attachments: A2AAttachment[] = [
      {
        contentType: "image/png",
        contentBase64: VALID_IMAGE_BASE64,
        name: "photo.png",
      },
    ];
    const stager = recordingStager([]);

    const { content, note } = await buildUserContent("Look", attachments, {
      ...geminiOpts(PDF_AND_IMAGES),
      sandboxByteLimit: 1024,
      stageAttachments: stager.fn,
    });

    expect(stager.calls).toHaveLength(0);
    expect(fileMediaTypes(content)).toEqual(["image/png"]);
    expect(note).toBe("");
  });
});

describe("executeA2AMessage current turn assembly", () => {
  function primeStreamMocks() {
    mockGetChatMcpTools.mockResolvedValue({});
    mockResolveForkParentSelection.mockResolvedValue({
      chatApiKeyId: "org-key",
      selectedModel: "claude-sonnet-4-6",
      selectedProvider: "anthropic",
    });
    mockCreateLLMModelForAgent.mockResolvedValue({
      model: { provider: "mock" },
      provider: "anthropic",
      apiKeySource: "org",
      anthropicNativeEndpoint: true,
    });
    mockStreamText.mockReturnValue({
      toUIMessageStream: vi.fn((options) => {
        const responseMessage = {
          id: "msg-1",
          role: "assistant",
          parts: [{ type: "text", text: "ok" }],
        };
        options?.onFinish?.({
          messages: [responseMessage],
          isContinuation: false,
          isAborted: false,
          responseMessage,
          finishReason: "stop",
        });
        return new ReadableStream({
          start(controller) {
            controller.close();
          },
        });
      }),
      fullStream: renderableFullStream(),
      text: Promise.resolve("ok"),
      usage: Promise.resolve(undefined),
      finishReason: Promise.resolve("stop"),
    });
  }

  test("appends exactly one current user turn to the provided history", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const actor = await makeUser();
    await makeMember(actor.id, org.id);
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
      systemPrompt: "Handle the task.",
    });
    primeStreamMocks();

    const history = [
      { role: "user" as const, content: "prior question" },
      { role: "assistant" as const, content: "earlier reply" },
    ];
    await executeA2AMessage({
      agentId: agent.id,
      message: "current question",
      messages: history,
      organizationId: org.id,
      userId: actor.id,
      conversationId: "conv-1",
    });

    const config = mockStreamText.mock.calls[0]?.[0];
    expect(config.messages).toHaveLength(history.length + 1);
    expect(config.messages.at(-1)).toMatchObject({
      role: "user",
      content: "current question",
    });
  });

  test("uses history as-is when the current turn has no text or attachments", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const actor = await makeUser();
    await makeMember(actor.id, org.id);
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
      systemPrompt: "Handle the task.",
    });
    primeStreamMocks();

    const history = [{ role: "user" as const, content: "prior question" }];
    await executeA2AMessage({
      agentId: agent.id,
      message: "",
      messages: history,
      organizationId: org.id,
      userId: actor.id,
      conversationId: "conv-1",
    });

    const config = mockStreamText.mock.calls[0]?.[0];
    expect(config.messages).toMatchObject(history);
  });

  test("a self-fork follows its parent's auto routing unless it asks for fast or smart", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const actor = await makeUser();
    await makeMember(actor.id, org.id);
    const router = await ensureAutoRouter(org.id);
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
      systemPrompt: "Handle the task.",
      autoRouterId: router.id,
    });
    const routed: Record<string, string | null | undefined> = {};
    for (const tier of [undefined, "normal", "fast", "smart"] as const) {
      primeStreamMocks();
      mockCreateLLMModelForAgent.mockClear();
      await executeA2AMessage({
        agentId: agent.id,
        message: "fork task",
        organizationId: org.id,
        userId: actor.id,
        conversationId: "conv-1",
        parentDelegationChain: agent.id,
        selfFork: true,
        tier,
      });
      routed[tier ?? "omitted"] =
        mockCreateLLMModelForAgent.mock.calls[0]?.[0].autoRouterId;
    }

    expect(routed).toEqual({
      omitted: router.id,
      normal: router.id,
      fast: null,
      smart: null,
    });
  });

  test("stops the run once the model repeatedly calls a tool outside the tool list", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const actor = await makeUser();
    await makeMember(actor.id, org.id);
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
      systemPrompt: "Handle the task.",
    });
    primeStreamMocks();

    await executeA2AMessage({
      agentId: agent.id,
      message: "do the thing",
      organizationId: org.id,
      userId: actor.id,
      conversationId: "conv-1",
    });

    const config = mockStreamText.mock.calls[0]?.[0];
    // This file stubs stepCountIs out, so the step-count condition is not a
    // real function here; only the run's own conditions are evaluated.
    const runIsStopped = () =>
      (config.stopWhen as unknown[])
        .filter((c): c is (arg: unknown) => boolean => typeof c === "function")
        .some((cond) => cond({ steps: [] }));

    // Headless runs have the same blind spot as chat: a tool outside the tool
    // list never reaches an execute wrapper, so nothing counts it. Drives this
    // config's own onStepFinish and stopWhen, so it fails if they are ever
    // handed different trackers — which leaves the ceiling silently inert.
    const unavailableStep = (attempt: number) => ({
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      finishReason: "tool-calls",
      toolCalls: [
        {
          type: "tool-call",
          toolCallId: `call-${attempt}`,
          toolName: "ghost_tool",
          input: { attempt },
          dynamic: true,
          invalid: true,
          error: new NoSuchToolError({
            toolName: "ghost_tool",
            availableTools: ["real_tool"],
          }),
        },
      ],
    });

    for (let i = 1; i < REPEAT_CALL_TERMINATION_CEILING; i++) {
      await config.onStepFinish(unavailableStep(i));
      expect(runIsStopped()).toBe(false);
    }

    await config.onStepFinish(unavailableStep(99));
    expect(runIsStopped()).toBe(true);
  });

  test("caps output tokens at the model's real ceiling, clamped by the operator ceiling", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const actor = await makeUser();
    await makeMember(actor.id, org.id);
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
      systemPrompt: "Handle the task.",
    });
    await ModelModel.upsert({
      externalId: "anthropic/claude-sonnet-4-6",
      provider: "anthropic",
      modelId: "claude-sonnet-4-6",
      description: "Claude Sonnet 4.6",
      contextLength: 200000,
      outputLength: 64000,
      inputModalities: ["text"],
      outputModalities: ["text"],
      supportsToolCalling: true,
      promptPricePerToken: null,
      completionPricePerToken: null,
      lastSyncedAt: new Date(),
    });
    primeStreamMocks();

    await executeA2AMessage({
      agentId: agent.id,
      message: "current question",
      organizationId: org.id,
      userId: actor.id,
      conversationId: "conv-1",
    });

    const config = mockStreamText.mock.calls[0]?.[0];
    expect(config.maxOutputTokens).toBe(32768);
  });

  test("falls back to the unknown-model output budget when no model row exists", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const actor = await makeUser();
    await makeMember(actor.id, org.id);
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
      systemPrompt: "Handle the task.",
    });
    primeStreamMocks();

    await executeA2AMessage({
      agentId: agent.id,
      message: "current question",
      organizationId: org.id,
      userId: actor.id,
      conversationId: "conv-1",
    });

    const config = mockStreamText.mock.calls[0]?.[0];
    expect(config.maxOutputTokens).toBe(8192);
  });
});

describe("executeA2AMessage model selection", () => {
  test("uses the shared conversation selection so delegated agents inherit the organization default model and key", async ({
    makeUser,
    makeOrganization,
    makeMember,
    makeAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
      systemPrompt: "Handle the task.",
    });

    mockResolveForkParentSelection.mockResolvedValue({
      chatApiKeyId: "org-key",
      selectedModel: "gemini-2.5-pro",
      selectedProvider: "gemini",
    });
    mockGetChatMcpTools.mockResolvedValue({});
    mockCreateLLMModelForAgent.mockResolvedValue({
      model: { provider: "mock" },
      provider: "gemini",
      apiKeySource: "org",
    });
    mockStreamText.mockReturnValue({
      toUIMessageStream: vi.fn((options) => {
        const responseMessage = {
          id: "msg-1",
          role: "assistant",
          parts: [{ type: "text", text: "Delegated response" }],
        };

        options?.onFinish?.({
          messages: [responseMessage],
          isContinuation: false,
          isAborted: false,
          responseMessage,
          finishReason: "stop",
        });

        return new ReadableStream({
          start(controller) {
            controller.close();
          },
        });
      }),
      fullStream: renderableFullStream(),
      text: Promise.resolve("Delegated response"),
      usage: Promise.resolve(undefined),
      finishReason: Promise.resolve("stop"),
    });

    await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: user.id,
      conversationId: "conv-1",
      parentDelegationChain: "agent-parent",
    });

    expect(mockResolveForkParentSelection).toHaveBeenCalledWith({
      agent: {
        autoRouterId: null,
        llmApiKeyId: null,
        modelId: null,
      },
      organizationId: org.id,
      userId: user.id,
      allowAutoModel: true,
      parentLlm: undefined,
    });
    expect(mockCreateLLMModelForAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: org.id,
        userId: user.id,
        agentId: agent.id,
        model: "gemini-2.5-pro",
        provider: "gemini",
        externalAgentId: `agent-parent:${agent.id}`,
        // The key selected with the model, not a fresh lookup that would
        // prefer the caller's personal key.
        agentLlmApiKeyId: "org-key",
      }),
    );
  });
});

describe("executeA2AMessage generated images", () => {
  test("asks a Gemini image model for images without tools, keeps what it draws and tells the delegating agent", async ({
    makeUser,
    makeOrganization,
    makeMember,
    makeAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
      name: "Nano Banana",
      systemPrompt: "Draw what you are asked for.",
    });

    mockResolveForkParentSelection.mockResolvedValue({
      chatApiKeyId: "org-key",
      selectedModel: "gemini-nano-banana-2.1",
      selectedProvider: "gemini",
    });
    // The image model takes no tools; the provider rejects a turn with them.
    mockGetChatMcpTools.mockResolvedValue({ some_tool: {} });
    await ModelModel.upsert({
      externalId: "gemini/gemini-nano-banana-2.1",
      provider: "gemini",
      modelId: "gemini-nano-banana-2.1",
      description: "Nano Banana 2.1",
      contextLength: 32768,
      outputLength: 32768,
      inputModalities: ["text", "image"],
      outputModalities: ["text", "image"],
      supportsToolCalling: false,
      promptPricePerToken: null,
      completionPricePerToken: null,
      lastSyncedAt: new Date(),
    });
    mockCreateLLMModelForAgent.mockResolvedValue({
      model: { provider: "mock" },
      provider: "gemini",
      apiKeySource: "org",
    });
    const png = Buffer.from("not really a png, but bytes");
    const responseMessage: UIMessage = {
      id: "msg-1",
      role: "assistant",
      parts: [
        { type: "text", text: "Here is a banana." },
        {
          type: "file",
          mediaType: "image/png",
          url: `data:image/png;base64,${png.toString("base64")}`,
        },
      ],
    };
    mockStreamText.mockReturnValue({
      toUIMessageStream: vi.fn((options) => {
        options?.onFinish?.({
          messages: [responseMessage],
          isContinuation: false,
          isAborted: false,
          responseMessage,
          finishReason: "stop",
        });
        return new ReadableStream({
          start(controller) {
            controller.close();
          },
        });
      }),
      fullStream: renderableFullStream(),
      text: Promise.resolve("Here is a banana."),
      usage: Promise.resolve(undefined),
      finishReason: Promise.resolve("stop"),
    });
    const sink = new GeneratedImageSink();

    const result = await executeA2AMessage({
      agentId: agent.id,
      message: "Draw a banana",
      organizationId: org.id,
      userId: user.id,
      parentDelegationChain: "agent-parent",
      generatedImages: sink,
    });

    expect(mockStreamText.mock.calls.at(-1)?.[0].providerOptions).toEqual({
      google: { responseModalities: ["TEXT", "IMAGE"] },
    });
    expect(mockStreamText.mock.calls.at(-1)?.[0]).not.toHaveProperty("tools");
    const [image] = sink.list();
    expect(image).toMatchObject({
      organizationId: org.id,
      userId: user.id,
      mimeType: "image/png",
    });
    expect(image.filename).toMatch(/^nano-banana-[0-9a-f]{8}\.png$/);
    expect(image.data.equals(png)).toBe(true);
    const saved = await fileStore.get({
      ref: image.fileId,
      organizationId: org.id,
      userId: user.id,
    });
    expect(saved?.data.equals(png)).toBe(true);
    // The delegating agent reads only the text, so it learns of the image.
    expect(result.text).toContain(`[The image ${image.filename} is attached`);
    // The bytes leave the message, which is stored and replayed.
    expect(
      result.responseUiMessage.parts.some((part) => part.type === "file"),
    ).toBe(false);
  });
});

describe("executeA2AMessage isolation scope", () => {
  function primeExecutionMocks() {
    mockGetChatMcpTools.mockClear();
    mockResolveForkParentSelection.mockResolvedValue({
      chatApiKeyId: "org-key",
      selectedModel: "gemini-2.5-pro",
      selectedProvider: "gemini",
    });
    mockGetChatMcpTools.mockResolvedValue({});
    mockCreateLLMModelForAgent.mockResolvedValue({
      model: { provider: "mock" },
      provider: "gemini",
      apiKeySource: "org",
    });
    mockStreamText.mockReturnValue({
      toUIMessageStream: vi.fn((options) => {
        const responseMessage = {
          id: "msg-1",
          role: "assistant",
          parts: [{ type: "text", text: "ok" }],
        };
        options?.onFinish?.({
          messages: [responseMessage],
          isContinuation: false,
          isAborted: false,
          responseMessage,
          finishReason: "stop",
        });
        return new ReadableStream({
          start(controller) {
            controller.close();
          },
        });
      }),
      fullStream: renderableFullStream(),
      text: Promise.resolve("ok"),
      usage: Promise.resolve(undefined),
      finishReason: Promise.resolve("stop"),
    });
  }

  function toolWiring(): { conversationId?: string; isolationKey?: string } {
    return mockGetChatMcpTools.mock.calls[0][0] as {
      conversationId?: string;
      isolationKey?: string;
    };
  }

  test("headless executions never fabricate a conversation id for tools", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const actor = await makeUser();
    await makeMember(actor.id, org.id);
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
      systemPrompt: "Handle the task.",
    });
    primeExecutionMocks();
    await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: actor.id,
    });

    const wiring = toolWiring();
    // tools may persist conversationId as a foreign key, so it must stay
    // absent; the generated execution key travels only as isolationKey.
    expect(wiring.conversationId).toBeUndefined();
    expect(wiring.isolationKey).toEqual(expect.any(String));
  });

  test("chat-delegated executions scope isolation by the real conversation id", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const actor = await makeUser();
    await makeMember(actor.id, org.id);
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
      systemPrompt: "Handle the task.",
    });
    primeExecutionMocks();
    await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: actor.id,
      conversationId: "conv-1",
    });

    const wiring = toolWiring();
    expect(wiring.conversationId).toBe("conv-1");
    expect(wiring.isolationKey).toBe("conv-1");
  });

  test("headless delegation inherits the parent's isolation key", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const actor = await makeUser();
    await makeMember(actor.id, org.id);
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
      systemPrompt: "Handle the task.",
    });
    primeExecutionMocks();
    await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: actor.id,
      isolationKey: "parent-execution-key",
    });

    const wiring = toolWiring();
    expect(wiring.conversationId).toBeUndefined();
    expect(wiring.isolationKey).toBe("parent-execution-key");
  });
});

describe("executeA2AMessage unavailable tool errors", () => {
  test("recovers unavailable-tool stream errors instead of failing the run", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const actor = await makeUser();
    await makeMember(actor.id, org.id);
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
      systemPrompt: "Handle the task.",
    });

    mockResolveForkParentSelection.mockResolvedValue({
      chatApiKeyId: "org-key",
      selectedModel: "claude-sonnet-4-6",
      selectedProvider: "anthropic",
    });
    mockGetChatMcpTools.mockResolvedValue({});
    mockCreateLLMModelForAgent.mockResolvedValue({
      model: { provider: "mock" },
      provider: "anthropic",
      apiKeySource: "org",
    });

    let capturedOnError: ((error: unknown) => string) | undefined;
    mockStreamText.mockReturnValue({
      toUIMessageStream: vi.fn((options) => {
        capturedOnError = options?.onError;
        const responseMessage = {
          id: "msg-1",
          role: "assistant",
          parts: [{ type: "text", text: "Recovered response" }],
        };

        options?.onFinish?.({
          messages: [responseMessage],
          isContinuation: false,
          isAborted: false,
          responseMessage,
          finishReason: "stop",
        });

        return new ReadableStream({
          start(controller) {
            controller.close();
          },
        });
      }),
      fullStream: renderableFullStream(),
      text: Promise.resolve("Recovered response"),
      usage: Promise.resolve(undefined),
      finishReason: Promise.resolve("stop"),
    });

    await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: actor.id,
      conversationId: "conv-1",
    });

    expect(capturedOnError).toBeDefined();

    const fromInstance = capturedOnError?.(
      new NoSuchToolError({
        toolName: "ghost_tool",
        availableTools: ["real_tool"],
      }),
    );
    expect(fromInstance).toContain(
      "The requested tool is not available in this chat.",
    );
    expect(fromInstance).toContain('"requestedToolName": "ghost_tool"');

    // the SDK's duplicate tool-error part arrives pre-stringified; it must be
    // recognized the same way, not escalated into a failed run
    const fromString = capturedOnError?.(
      "Model tried to call unavailable tool 'ghost_tool'. Available tools: real_tool.",
    );
    expect(fromString).toBe(fromInstance);

    // unrelated stream errors keep failing the run
    expect(() => capturedOnError?.(new Error("boom"))).toThrow("boom");
  });
});

describe("executeA2AMessage invalid tool input", () => {
  test("reports unrepairable tool arguments to the model instead of failing the run", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const actor = await makeUser();
    await makeMember(actor.id, org.id);
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
      systemPrompt: "Handle the task.",
    });

    mockResolveForkParentSelection.mockResolvedValue({
      chatApiKeyId: "org-key",
      selectedModel: "claude-sonnet-4-6",
      selectedProvider: "anthropic",
    });
    mockGetChatMcpTools.mockResolvedValue({});
    mockCreateLLMModelForAgent.mockResolvedValue({
      model: { provider: "mock" },
      provider: "anthropic",
      apiKeySource: "org",
    });

    let capturedOnError: ((error: unknown) => string) | undefined;
    mockStreamText.mockReturnValue({
      toUIMessageStream: vi.fn((options) => {
        capturedOnError = options?.onError;
        const responseMessage = {
          id: "msg-1",
          role: "assistant",
          parts: [{ type: "text", text: "Recovered response" }],
        };
        options?.onFinish?.({
          messages: [responseMessage],
          isContinuation: false,
          isAborted: false,
          responseMessage,
          finishReason: "stop",
        });
        return new ReadableStream({
          start(controller) {
            controller.close();
          },
        });
      }),
      fullStream: renderableFullStream(),
      text: Promise.resolve("Recovered response"),
      usage: Promise.resolve(undefined),
      finishReason: Promise.resolve("stop"),
    });

    await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: actor.id,
      conversationId: "conv-1",
    });

    // Arguments cut off mid-object: no repair can complete them.
    const invalid = new InvalidToolInputError({
      toolName: "archestra__save_file",
      toolInput: '{"filename":"report.md".',
      cause: new Error("Expected ',' or '}' after property value"),
    });
    const transform = mockStreamText.mock.calls[0]?.[0]?.experimental_transform;
    expect(transform).toBeTypeOf("function");
    const passed: Array<{ type: string; error?: unknown }> = [];
    const writer = transform({ tools: {}, stopStream: () => {} });
    const reader = writer.readable.getReader();
    const writing = (async () => {
      const w = writer.writable.getWriter();
      await w.write({
        type: "tool-call",
        toolCallId: "call-1",
        toolName: "archestra__save_file",
        input: '{"filename":"report.md".',
        invalid: true,
        error: invalid,
      });
      await w.write({
        type: "tool-error",
        toolCallId: "call-1",
        toolName: "archestra__save_file",
        input: '{"filename":"report.md".',
        error: invalid.message,
      });
      await w.close();
    })();
    for (
      let next = await reader.read();
      !next.done;
      next = await reader.read()
    ) {
      passed.push(next.value);
    }
    await writing;

    expect(capturedOnError).toBeDefined();
    // Both the invalid call and its tool-error part come back as tool errors.
    expect(capturedOnError?.(passed[0]?.error)).toContain(
      "Invalid input for tool archestra__save_file",
    );
    expect(capturedOnError?.(passed[1]?.error)).toContain(
      "Invalid input for tool archestra__save_file",
    );
    // Unrelated stream errors keep failing the run.
    expect(() => capturedOnError?.(new Error("boom"))).toThrow("boom");
  });
});

describe("executeA2AMessage skill catalog", () => {
  function primeMocks(tools: Record<string, unknown>) {
    mockStreamText.mockClear();
    mockBuildSkillCatalogPrompt.mockClear();
    mockListAccessibleCatalogSkills.mockReset();
    mockListAccessibleCatalogSkills.mockResolvedValue([]);
    mockResolveForkParentSelection.mockResolvedValue({
      chatApiKeyId: "org-key",
      selectedModel: "gemini-2.5-pro",
      selectedProvider: "gemini",
    });
    mockCreateLLMModelForAgent.mockResolvedValue({
      model: { provider: "mock" },
      provider: "gemini",
      apiKeySource: "org",
    });
    mockGetChatMcpTools.mockResolvedValue(tools);
    mockStreamText.mockReturnValue({
      toUIMessageStream: vi.fn((options) => {
        const responseMessage = {
          id: "msg-1",
          role: "assistant",
          parts: [{ type: "text", text: "done" }],
        };
        options?.onFinish?.({
          messages: [responseMessage],
          isContinuation: false,
          isAborted: false,
          responseMessage,
          finishReason: "stop",
        });
        return new ReadableStream({
          start(controller) {
            controller.close();
          },
        });
      }),
      fullStream: renderableFullStream(),
      text: Promise.resolve("done"),
      usage: Promise.resolve(undefined),
      finishReason: Promise.resolve("stop"),
    });
  }

  test("appends the skill catalog to the system prompt when the agent can load skills", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const actor = await makeUser();
    await makeMember(actor.id, org.id);
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
      systemPrompt: "Handle the task.",
    });
    primeMocks({
      [TOOL_LOAD_SKILL_FULL_NAME]: { description: "Load" },
    });
    mockBuildSkillCatalogPrompt.mockResolvedValue(
      '<available_skills>\n<skill name="pdf">x</skill>\n</available_skills>',
    );

    await executeA2AMessage({
      agentId: agent.id,
      message: "do it",
      organizationId: org.id,
      userId: actor.id,
      conversationId: "conv-1",
    });

    expect(mockListAccessibleCatalogSkills).toHaveBeenCalledWith({
      organizationId: org.id,
      userId: actor.id,
      agentId: agent.id,
    });
    expect(mockBuildSkillCatalogPrompt).toHaveBeenCalledWith({
      organizationId: org.id,
      userId: actor.id,
      agentId: agent.id,
      catalogSkills: [],
      promptBudget: { canSearchCatalog: false },
    });
    const system = mockStreamText.mock.calls[0]?.[0].system;
    expect(system).toContain("Handle the task.");
    expect(system).toContain("<available_skills>");
  });

  test("omits the skill catalog but keeps the shared tool instructions when no skill tools are available", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const actor = await makeUser();
    await makeMember(actor.id, org.id);
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
      systemPrompt: "Handle the task.",
    });
    primeMocks({});
    mockBuildSkillCatalogPrompt.mockResolvedValue("<available_skills>...");

    await executeA2AMessage({
      agentId: agent.id,
      message: "do it",
      organizationId: org.id,
      userId: actor.id,
      conversationId: "conv-1",
    });

    expect(mockBuildSkillCatalogPrompt).not.toHaveBeenCalled();
    const system = mockStreamText.mock.calls[0]?.[0].system;
    expect(system).toContain("Handle the task.");
    expect(system).not.toContain("<available_skills>");
    expect(system).toContain(TOOL_DENIAL_INSTRUCTION);
  });
});

describe("emitSubagentToolCalls", () => {
  type Emitted = {
    parentToolCallId: string;
    toolCallId: string;
    toolName: string;
    input?: unknown;
    output?: unknown;
    state?: string;
    errorText?: string;
  };
  const fakeBridge = () => {
    const emitted: Emitted[] = [];
    return {
      bridge: {
        setWriter: () => {},
        emit: (d: Emitted) => emitted.push(d),
        collected: () => [],
      },
      emitted,
    };
  };

  test("emits one call per tool part, attributed to the delegation call", () => {
    const { bridge, emitted } = fakeBridge();
    emitSubagentToolCalls({
      bridge,
      parentToolCallId: "P1",
      message: {
        id: "m",
        role: "assistant",
        parts: [
          { type: "text", text: "thinking" },
          {
            type: "tool-web_search",
            toolCallId: "C1",
            state: "output-available",
            input: { q: "x" },
            output: { hits: 1 },
          },
          {
            type: "dynamic-tool",
            toolName: "fetch",
            toolCallId: "C2",
            state: "output-error",
            errorText: "boom",
          },
        ],
      } as unknown as UIMessage,
    });

    expect(emitted).toHaveLength(2);
    expect(emitted[0]).toMatchObject({
      parentToolCallId: "P1",
      toolCallId: "C1",
      toolName: "web_search",
      input: { q: "x" },
      output: { hits: 1 },
    });
    expect(emitted[1]).toMatchObject({
      parentToolCallId: "P1",
      toolCallId: "C2",
      toolName: "fetch",
      errorText: "boom",
    });
  });

  test("a nested delegation call surfaces as a tool part (its children come from its own run)", () => {
    const { bridge, emitted } = fakeBridge();
    emitSubagentToolCalls({
      bridge,
      parentToolCallId: "P1",
      message: {
        id: "m",
        role: "assistant",
        parts: [
          {
            type: "tool-agent__grandchild",
            toolCallId: "C2",
            state: "output-available",
            input: { message: "do" },
          },
        ],
      } as unknown as UIMessage,
    });
    expect(emitted).toEqual([
      {
        parentToolCallId: "P1",
        toolCallId: "C2",
        toolName: "agent__grandchild",
        input: { message: "do" },
        state: "output-available",
      },
    ]);
  });

  test("skips parts that are not tool calls", () => {
    const { bridge, emitted } = fakeBridge();
    emitSubagentToolCalls({
      bridge,
      parentToolCallId: "P1",
      message: {
        id: "m",
        role: "assistant",
        parts: [
          { type: "text", text: "hi" },
          { type: "reasoning", text: "hmm" },
          { type: "step-start" },
        ],
      } as unknown as UIMessage,
    });
    expect(emitted).toHaveLength(0);
  });

  test("collapses input-available then output-available for the same id (last wins)", () => {
    const { bridge, emitted } = fakeBridge();
    emitSubagentToolCalls({
      bridge,
      parentToolCallId: "P1",
      message: {
        id: "m",
        role: "assistant",
        parts: [
          {
            type: "tool-web_search",
            toolCallId: "C1",
            state: "input-available",
            input: { q: "x" },
          },
          {
            type: "tool-web_search",
            toolCallId: "C1",
            state: "output-available",
            input: { q: "x" },
            output: { hits: 1 },
          },
        ],
      } as unknown as UIMessage,
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      toolCallId: "C1",
      state: "output-available",
      output: { hits: 1 },
    });
  });

  test("falls back to 'unknown' for a dynamic-tool part with no toolName", () => {
    const { bridge, emitted } = fakeBridge();
    emitSubagentToolCalls({
      bridge,
      parentToolCallId: "P1",
      message: {
        id: "m",
        role: "assistant",
        parts: [
          { type: "dynamic-tool", toolCallId: "C1", state: "output-available" },
        ],
      } as unknown as UIMessage,
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0].toolName).toBe("unknown");
  });

  test("skips a tool part that has no toolCallId", () => {
    const { bridge, emitted } = fakeBridge();
    emitSubagentToolCalls({
      bridge,
      parentToolCallId: "P1",
      message: {
        id: "m",
        role: "assistant",
        parts: [{ type: "tool-web_search", state: "output-available" }],
      } as unknown as UIMessage,
    });
    expect(emitted).toHaveLength(0);
  });

  test("emits nothing for a message with no parts", () => {
    const { bridge, emitted } = fakeBridge();
    emitSubagentToolCalls({
      bridge,
      parentToolCallId: "P1",
      message: { id: "m", role: "assistant" } as unknown as UIMessage,
    });
    expect(emitted).toHaveLength(0);
  });

  test("live emitter surfaces a call when its input is ready and again when it settles", () => {
    const { bridge, emitted } = fakeBridge();
    const emit = createLiveSubagentToolCallEmitter({
      bridge,
      parentToolCallId: "P1",
    });

    emit({
      type: "tool-input-available",
      toolCallId: "C1",
      toolName: "web_search",
      input: { q: "nitpicker" },
    });
    emit({ type: "text-delta", id: "t", delta: "thinking" });
    emit({ type: "tool-output-error", toolCallId: "C2", errorText: "lost" });
    emit({
      type: "tool-input-available",
      toolCallId: "C2",
      toolName: "fetch",
      input: {},
    });
    emit({ type: "tool-output-available", toolCallId: "C1", output: "1.2.3" });
    emit({ type: "tool-output-error", toolCallId: "C2", errorText: "404" });

    expect(emitted).toEqual([
      {
        parentToolCallId: "P1",
        toolCallId: "C1",
        toolName: "web_search",
        input: { q: "nitpicker" },
        state: "input-available",
      },
      {
        parentToolCallId: "P1",
        toolCallId: "C2",
        toolName: "fetch",
        input: {},
        state: "input-available",
      },
      {
        parentToolCallId: "P1",
        toolCallId: "C1",
        toolName: "web_search",
        input: { q: "nitpicker" },
        state: "output-available",
        output: "1.2.3",
      },
      {
        parentToolCallId: "P1",
        toolCallId: "C2",
        toolName: "fetch",
        input: {},
        state: "output-error",
        errorText: "404",
      },
    ]);
  });
});
