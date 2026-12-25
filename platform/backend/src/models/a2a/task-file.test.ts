import { A2AProtocolTaskState } from "@/agents/a2a/a2a-protocol";
import { describe, expect, test } from "@/test";
import FileModel from "../file";
import A2AContextModel from "./context";
import A2ATaskModel from "./task";
import A2ATaskFileModel from "./task-file";

async function createTask(agentId: string | null) {
  const context = await A2AContextModel.create({
    actorKind: "user",
    actorId: crypto.randomUUID(),
  });
  return await A2ATaskModel.create({
    contextId: context.id,
    agentId,
    state: A2AProtocolTaskState.Working,
  });
}

async function createFile(params: {
  organizationId: string;
  userId: string;
  filename: string;
}) {
  const data = Buffer.from(`contents of ${params.filename}`);
  return await FileModel.insertRow({
    organizationId: params.organizationId,
    userId: params.userId,
    projectId: null,
    conversationId: null,
    filename: params.filename,
    mimeType: "text/plain",
    sizeBytes: data.byteLength,
    storageProvider: "db",
    data,
    objectKey: null,
  });
}

describe("A2ATaskFileModel", () => {
  test("lists a task's files in the order the run produced them, once each", async ({
    makeInternalAgent,
    makeUser,
  }) => {
    const agent = await makeInternalAgent();
    const user = await makeUser();
    const task = await createTask(agent.id);
    const first = await createFile({
      organizationId: agent.organizationId,
      userId: user.id,
      filename: "summary.md",
    });
    const second = await createFile({
      organizationId: agent.organizationId,
      userId: user.id,
      filename: "chart.csv",
    });

    await A2ATaskFileModel.recordForTask({ taskId: task.id, fileId: first.id });
    await A2ATaskFileModel.recordForTask({
      taskId: task.id,
      fileId: second.id,
    });
    // An overwrite reports the same file again.
    await A2ATaskFileModel.recordForTask({ taskId: task.id, fileId: first.id });

    expect(await A2ATaskFileModel.findDeliveredFiles(task.id)).toEqual([
      { fileId: first.id, filename: "summary.md", mimeType: "text/plain" },
      { fileId: second.id, filename: "chart.csv", mimeType: "text/plain" },
    ]);
    expect(
      await A2ATaskFileModel.isDeliveredByTask({
        taskId: task.id,
        fileId: second.id,
      }),
    ).toBe(true);
  });

  test("records nothing for a run id that names no task, or a file from another organization", async ({
    makeInternalAgent,
    makeOrganization,
    makeUser,
  }) => {
    const agent = await makeInternalAgent();
    const user = await makeUser();
    const otherOrg = await makeOrganization();
    const task = await createTask(agent.id);
    const ownFile = await createFile({
      organizationId: agent.organizationId,
      userId: user.id,
      filename: "own.txt",
    });
    const foreignFile = await createFile({
      organizationId: otherOrg.id,
      userId: user.id,
      filename: "foreign.txt",
    });

    // A chat turn or a schedule run also carries a run id.
    await A2ATaskFileModel.recordForTask({
      taskId: crypto.randomUUID(),
      fileId: ownFile.id,
    });
    await A2ATaskFileModel.recordForTask({
      taskId: "not-a-uuid",
      fileId: ownFile.id,
    });
    await A2ATaskFileModel.recordForTask({
      taskId: task.id,
      fileId: foreignFile.id,
    });

    expect(await A2ATaskFileModel.findDeliveredFiles(task.id)).toEqual([]);
    expect(
      await A2ATaskFileModel.isDeliveredByTask({
        taskId: task.id,
        fileId: ownFile.id,
      }),
    ).toBe(false);
  });

  test("a deleted file is no longer delivered", async ({
    makeInternalAgent,
    makeUser,
  }) => {
    const agent = await makeInternalAgent();
    const user = await makeUser();
    const task = await createTask(agent.id);
    const file = await createFile({
      organizationId: agent.organizationId,
      userId: user.id,
      filename: "gone.txt",
    });
    await A2ATaskFileModel.recordForTask({ taskId: task.id, fileId: file.id });

    await FileModel.deleteById(file.id);

    expect(await A2ATaskFileModel.findDeliveredFiles(task.id)).toEqual([]);
  });
});
