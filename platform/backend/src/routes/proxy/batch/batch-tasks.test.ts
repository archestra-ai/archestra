import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import ProxyProviderBatchModel from "@/models/proxy-provider-batch";
import type { taskQueueService } from "@/task-queue";
import { describe, expect, test } from "@/test";
import type { InsertProxyProviderBatch } from "@/types/proxy-provider-batch";
import { registerLlmBatchTaskHandlers } from "./batch-tasks";

type Handler = (payload: Record<string, unknown>) => Promise<void>;

/** The handlers as the server registers them, without a running worker. */
function handlers(): Record<string, Handler> {
  const registered: Record<string, Handler> = {};
  registerLlmBatchTaskHandlers({
    registerHandler: (type: string, handler: Handler) => {
      registered[type] = handler;
    },
  } as unknown as typeof taskQueueService);
  return registered;
}

const batch = (
  overrides: Partial<InsertProxyProviderBatch>,
): InsertProxyProviderBatch => ({
  organizationId: "",
  principalKind: "virtual_key",
  principalId: "key-1",
  provider: "anthropic",
  api: "message-batches",
  accountBinding: "binding",
  providerApiKeyId: crypto.randomUUID(),
  agentId: crypto.randomUUID(),
  state: "submitted",
  requestCount: 1,
  requestsByModel: { "batch-model": 1 },
  attribution: {
    billing: { organizationId: "", environmentId: null, entities: [] },
  },
  metadata: {},
  ...overrides,
});

const settlementTasks = () =>
  db
    .select()
    .from(schema.tasksTable)
    .where(eq(schema.tasksTable.taskType, "llm_batch_settlement"));

describe("batch settlement tasks", () => {
  test("the sweep queues one settlement step per due batch and never doubles one", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const past = new Date(Date.now() - 60_000);
    const due = await ProxyProviderBatchModel.create(
      batch({ organizationId, upstreamBatchId: "native-1", nextPollAt: past }),
    );
    await ProxyProviderBatchModel.create(
      batch({
        organizationId,
        upstreamBatchId: "native-2",
        nextPollAt: new Date(Date.now() + 3_600_000),
      }),
    );
    await ProxyProviderBatchModel.create(
      batch({ organizationId, upstreamBatchId: "native-3", state: "settled" }),
    );
    const { check_due_llm_batch_settlements: sweep } = handlers();

    await sweep({});
    await sweep({});

    const tasks = await settlementTasks();
    expect(tasks.map((task) => task.payload)).toEqual([{ batchId: due.id }]);
  });

  test("a batch the provider never confirmed is closed once it is stale", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const stale = await ProxyProviderBatchModel.create(
      batch({
        organizationId,
        state: "creating",
        createdAt: new Date(Date.now() - 3_600_000),
      }),
    );
    const fresh = await ProxyProviderBatchModel.create(
      batch({ organizationId, state: "creating" }),
    );
    const registered = handlers();

    await registered.check_due_llm_batch_settlements({});
    const tasks = await settlementTasks();
    expect(tasks.map((task) => task.payload)).toEqual([{ batchId: stale.id }]);
    await registered.llm_batch_settlement({ batchId: stale.id });

    expect(await ProxyProviderBatchModel.findById(stale.id)).toMatchObject({
      state: "settlement_failed",
    });
    expect(await ProxyProviderBatchModel.findById(fresh.id)).toMatchObject({
      state: "creating",
    });
  });
});
