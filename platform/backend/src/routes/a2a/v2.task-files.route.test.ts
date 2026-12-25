import {
  getArchestraToolFullName,
  TOOL_SAVE_FILE_SHORT_NAME,
} from "@archestra/shared";
import { vi } from "vitest";
import type { A2AExecuteParams } from "@/agents/a2a-executor";
import { executeArchestraTool } from "@/archestra-mcp-server";
import config from "@/config";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { afterEach, beforeEach, describe, expect, test } from "@/test";

const { mockExecuteA2AMessage, mockValidateMCPGatewayToken } = vi.hoisted(
  () => ({
    mockExecuteA2AMessage: vi.fn(),
    mockValidateMCPGatewayToken: vi.fn(),
  }),
);

vi.mock("@/agents/a2a-executor", () => ({
  executeA2AMessage: (...args: unknown[]) => mockExecuteA2AMessage(...args),
}));

vi.mock("@/routes/mcp-gateway/utils", async () => {
  const actual = await vi.importActual<
    typeof import("@/routes/mcp-gateway/utils")
  >("@/routes/mcp-gateway/utils");
  return {
    ...actual,
    validateMCPGatewayToken: (...args: unknown[]) =>
      mockValidateMCPGatewayToken(...args),
  };
});

vi.mock("@/observability/tracing", async () => {
  const actual = await vi.importActual<
    typeof import("@/observability/tracing")
  >("@/observability/tracing");
  return {
    ...actual,
    startActiveChatSpan: async <T>(params: {
      callback: () => Promise<T>;
    }): Promise<T> => params.callback(),
  };
});

const SAVE_FILE = getArchestraToolFullName(TOOL_SAVE_FILE_SHORT_NAME);

type ArtifactPart = {
  text?: string;
  url?: string;
  filename?: string;
  mediaType?: string;
};

/**
 * A run that writes files the way a real one does — the agent calls
 * `save_file` through the built-in dispatcher, under the run's id — then
 * answers in text.
 */
function mockExecutorSavingFiles(
  files: { filename: string; content: string; mimeType?: string }[],
) {
  mockExecuteA2AMessage.mockImplementation(async (params: A2AExecuteParams) => {
    for (const file of files) {
      const result = await executeArchestraTool(SAVE_FILE, file, {
        agent: { id: params.agentId, name: "A2A Agent" },
        agentId: params.agentId,
        organizationId: params.organizationId,
        userId: params.userId,
        runId: params.runId,
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
    }
    const text = "Here are your files.";
    const messageId = crypto.randomUUID();
    return {
      messageId,
      text,
      finishReason: "stop",
      responseUiMessage: {
        id: messageId,
        role: "assistant",
        parts: [{ type: "text", text }],
      },
    };
  });
}

describe("a2a v2 task files", () => {
  let app: FastifyInstanceWithZod;
  let agentId: string;
  let organizationId: string;
  let userId: string;
  let originalSandboxEnabled: boolean;

  beforeEach(
    async ({
      makeInternalAgent,
      makeUser,
      makeMember,
      seedAndAssignArchestraTools,
    }) => {
      originalSandboxEnabled = config.skillsSandbox.enabled;
      config.skillsSandbox.enabled = true;
      const agent = await makeInternalAgent();
      await seedAndAssignArchestraTools(agent.id);
      const user = await makeUser();
      await makeMember(user.id, agent.organizationId);
      agentId = agent.id;
      organizationId = agent.organizationId;
      userId = user.id;

      mockValidateMCPGatewayToken.mockResolvedValue({ organizationId, userId });

      app = createFastifyInstance();
      const { default: a2aV2Routes } = await import("./v2");
      await app.register(a2aV2Routes);
    },
  );

  afterEach(async () => {
    config.skillsSandbox.enabled = originalSandboxEnabled;
    vi.restoreAllMocks();
    mockExecuteA2AMessage.mockReset();
    mockValidateMCPGatewayToken.mockReset();
    await app.close();
  });

  async function rpc(id: number, method: string, params: unknown) {
    const response = await app.inject({
      method: "POST",
      url: `/v2/a2a/${agentId}`,
      headers: { authorization: "Bearer test-token" },
      payload: { jsonrpc: "2.0", id, method, params },
    });
    return response.json();
  }

  async function runTaskToCompletion(): Promise<{
    id: string;
    artifacts: { parts: ArtifactPart[] }[];
  }> {
    const sent = await rpc(1, "SendMessage", {
      message: {
        messageId: crypto.randomUUID(),
        role: "ROLE_USER",
        parts: [{ text: "Make me a report" }],
      },
      configuration: { returnImmediately: true },
    });
    const taskId: string = sent.result.task.id;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const body = await rpc(2, "GetTask", { id: taskId });
      if (body.result?.status?.state === "TASK_STATE_COMPLETED") {
        return body.result;
      }
      if (body.result?.status?.state === "TASK_STATE_FAILED") {
        throw new Error(
          `Task failed: ${JSON.stringify(body.result.status.message)}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Task ${taskId} never completed`);
  }

  function download(url: string, token: string | null = "test-token") {
    return app.inject({
      method: "GET",
      url: new URL(url).pathname,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
  }

  test("a completed task delivers the files its run saved as url file parts the caller can download", async () => {
    mockExecutorSavingFiles([
      {
        filename: "report.csv",
        content: "region,total\nnorth,42\n",
        mimeType: "text/csv",
      },
      // No declared type: stored, and delivered, as plain bytes.
      { filename: "notes.md", content: "# Notes\n" },
    ]);

    const task = await runTaskToCompletion();

    const parts = task.artifacts[0].parts;
    expect(parts[0]).toEqual({ text: "Here are your files." });
    expect(parts.slice(1)).toEqual([
      {
        url: expect.stringMatching(
          new RegExp(
            `^${config.frontendBaseUrl.replace(/\/$/, "")}/v2/a2a/${agentId}/tasks/${task.id}/files/[0-9a-f-]{36}$`,
          ),
        ),
        filename: "report.csv",
        mediaType: "text/csv",
      },
      {
        url: expect.any(String),
        filename: "notes.md",
        mediaType: "application/octet-stream",
      },
    ]);

    const response = await download(parts[1].url as string);
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("region,total\nnorth,42\n");
    expect(response.headers["content-type"]).toContain("text/csv");
    expect(response.headers["content-disposition"]).toBe(
      `attachment; filename="report.csv"; filename*=UTF-8''report.csv`,
    );
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
  });

  test("the download needs a credential that can read the task", async ({
    makeUser,
    makeMember,
  }) => {
    mockExecutorSavingFiles([{ filename: "secret.txt", content: "mine" }]);
    const task = await runTaskToCompletion();
    const url = task.artifacts[0].parts[1].url as string;

    const anonymous = await download(url, null);
    expect(anonymous.statusCode).toBe(401);

    // Another member of the organization, with their own valid token.
    const otherUser = await makeUser();
    await makeMember(otherUser.id, organizationId);
    mockValidateMCPGatewayToken.mockResolvedValue({
      organizationId,
      userId: otherUser.id,
    });
    const stranger = await download(url);
    expect(stranger.statusCode).toBe(404);
  });

  test("a task's URL serves only the files that task produced", async () => {
    // A file the same caller saved outside any task.
    const outside = await executeArchestraTool(
      SAVE_FILE,
      { filename: "unrelated.txt", content: "not part of the task" },
      {
        agent: { id: agentId, name: "A2A Agent" },
        agentId,
        organizationId,
        userId,
      },
    );
    const outsideFileId = (outside.structuredContent as { fileId: string })
      .fileId;

    mockExecutorSavingFiles([{ filename: "result.txt", content: "done" }]);
    const task = await runTaskToCompletion();
    const url = task.artifacts[0].parts[1].url as string;
    const forged = url.replace(/[^/]+$/, outsideFileId);

    const response = await download(forged);
    expect(response.statusCode).toBe(404);
  });
});
