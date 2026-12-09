import type { UIMessage } from "ai";
import { A2AProtocolTaskState } from "@/agents/a2a/a2a-protocol";
import db, { schema } from "@/database";
import A2AContextModel from "@/models/a2a/context";
import A2ATaskModel from "@/models/a2a/task";
import A2ATaskFileModel from "@/models/a2a/task-file";
import { describe, expect, test } from "@/test";
import { GeneratedImageSink, keepGeneratedImages } from "./generated-images";

const png = Buffer.from("png bytes");

function messageWithImage(): UIMessage {
  return {
    id: "msg-1",
    role: "assistant",
    parts: [
      { type: "text", text: "Here it is." },
      {
        type: "file",
        mediaType: "image/png",
        url: `data:image/png;base64,${png.toString("base64")}`,
      },
      // A linked file carries no bytes to keep, so it stays as it is.
      {
        type: "file",
        mediaType: "image/png",
        url: "https://example.com/chart.png",
      },
    ],
  };
}

describe("keepGeneratedImages", () => {
  test("delivers an image drawn in an A2A task as one of the task's files", async ({
    makeInternalAgent,
  }) => {
    const agent = await makeInternalAgent();
    // A better-auth user id: a random string, not a UUID.
    const [user] = await db
      .insert(schema.usersTable)
      .values({
        id: "cFzyRfYd2MRW9ZbPK6cxB1lkP9bOeRfQ",
        name: "Better Auth User",
        email: "better-auth-user@test.com",
        emailVerified: true,
      })
      .returning();
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: user.id,
    });
    const task = await A2ATaskModel.create({
      contextId: context.id,
      agentId: agent.id,
      state: A2AProtocolTaskState.Working,
    });
    const message = messageWithImage();
    const sink = new GeneratedImageSink();

    const kept = await keepGeneratedImages({
      message,
      organizationId: agent.organizationId,
      userId: user.id,
      agentName: "Nano Banana",
      runId: task.id,
      sink,
    });

    expect(kept).toHaveLength(1);
    expect(sink.list()).toEqual(kept);
    expect(await A2ATaskFileModel.findDeliveredFiles(task.id)).toEqual([
      {
        fileId: kept[0].fileId,
        filename: kept[0].filename,
        mimeType: "image/png",
      },
    ]);
    expect(message.parts.map((part) => part.type)).toEqual([
      "text",
      "text",
      "file",
    ]);
  });

  test("keeps nothing for a run with no user behind it", async ({
    makeInternalAgent,
  }) => {
    const agent = await makeInternalAgent();
    const message = messageWithImage();

    const kept = await keepGeneratedImages({
      message,
      organizationId: agent.organizationId,
      userId: "system",
      agentName: "Nano Banana",
    });

    expect(kept).toEqual([]);
    expect(message.parts[1]).toMatchObject({ type: "file" });
  });
});
