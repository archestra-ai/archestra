import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, test, vi } from "vitest";

const mockExecuteSync = vi.hoisted(() => vi.fn());
vi.mock("@/knowledge-base", () => ({
  connectorSyncService: { executeSync: mockExecuteSync },
}));

const mockEnqueue = vi.hoisted(() => vi.fn().mockResolvedValue("task-id"));
vi.mock("@/task-queue", () => ({
  taskQueueService: { enqueue: mockEnqueue },
}));

const mockWithinResumeBudget = vi.hoisted(() => vi.fn());
vi.mock("./connector-resume-budget", () => ({
  withinResumeBudget: mockWithinResumeBudget,
}));

vi.mock("@/entrypoints/_shared/log-capture", () => ({
  createCapturingLogger: () => ({
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      child: vi.fn().mockReturnThis(),
      fatal: vi.fn(),
    },
    getLogOutput: () => "",
  }),
}));

import { handleConnectorSync } from "./connector-sync-handler";

describe("handleConnectorSync", () => {
  let connectorId: string;

  beforeEach(() => {
    connectorId = randomUUID();
    vi.clearAllMocks();
    mockWithinResumeBudget.mockResolvedValue(true);
  });

  test("enqueues a continuation on a partial result when within the run budget", async () => {
    mockExecuteSync.mockResolvedValue({ status: "partial" });
    mockWithinResumeBudget.mockResolvedValue(true);

    await handleConnectorSync({ connectorId });

    expect(mockWithinResumeBudget).toHaveBeenCalledWith({
      connectorId,
      runType: "content",
    });
    expect(mockEnqueue).toHaveBeenCalledWith({
      taskType: "connector_sync",
      payload: { connectorId },
    });
  });

  test("does not enqueue a continuation when the connector is over its run budget", async () => {
    mockExecuteSync.mockResolvedValue({ status: "partial" });
    mockWithinResumeBudget.mockResolvedValue(false);

    await handleConnectorSync({ connectorId });

    expect(mockEnqueue).not.toHaveBeenCalled();
  });
});
