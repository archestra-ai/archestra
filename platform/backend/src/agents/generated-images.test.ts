import type { UIMessage } from "ai";
import { A2AProtocolTaskState } from "@/agents/a2a/a2a-protocol";
import db, { schema } from "@/database";
import A2AContextModel from "@/models/a2a/context";
import A2ATaskModel from "@/models/a2a/task";
import A2ATaskFileModel from "@/models/a2a/task-file";
import { describe, expect, test } from "@/test";
import {
  GeneratedImageSink,
  keepGeneratedImages,
  LiveImageFilter,
} from "./generated-images";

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

  test("keeps an image drawn while thinking and again as the answer only once", async ({
    makeInternalAgent,
    makeUser,
  }) => {
    const agent = await makeInternalAgent();
    const user = await makeUser();
    const dataUrl = `data:image/png;base64,${png.toString("base64")}`;
    // Gemini's image models return their drafts as thought images; the last
    // draft is the final image, which then comes again as the answer.
    const message: UIMessage = {
      id: "msg-1",
      role: "assistant",
      parts: [
        {
          type: "file",
          mediaType: "image/png",
          url: `data:image/png;base64,${Buffer.from("draft").toString("base64")}`,
          providerMetadata: { google: { thought: true } },
        },
        // A draft with no bytes to keep is still only a draft.
        {
          type: "file",
          mediaType: "image/png",
          url: "https://example.com/draft.png",
          providerMetadata: { vertex: { thought: true } },
        },
        {
          type: "file",
          mediaType: "image/png",
          url: dataUrl,
          providerMetadata: { google: { thought: true } },
        },
        { type: "text", text: "Here it is." },
        { type: "file", mediaType: "image/png", url: dataUrl },
        { type: "file", mediaType: "image/png", url: dataUrl },
      ],
    };
    const sink = new GeneratedImageSink();

    const kept = await keepGeneratedImages({
      message,
      organizationId: agent.organizationId,
      userId: user.id,
      agentName: "Nano Banana",
      sink,
    });

    expect(kept).toHaveLength(1);
    expect(kept[0].data).toEqual(png);
    expect(sink.list()).toEqual(kept);
    expect(message.parts).toEqual([
      { type: "text", text: "Here it is." },
      {
        type: "text",
        text: `[Image ${kept[0].filename} was attached to the reply.]`,
      },
    ]);
  });

  test("keeps the last draft when the model stopped before its answer", async ({
    makeInternalAgent,
    makeUser,
  }) => {
    const agent = await makeInternalAgent();
    const user = await makeUser();
    const message: UIMessage = {
      id: "msg-1",
      role: "assistant",
      parts: [
        {
          type: "file",
          mediaType: "image/png",
          url: `data:image/png;base64,${Buffer.from("draft").toString("base64")}`,
          providerMetadata: { google: { thought: true } },
        },
        {
          type: "file",
          mediaType: "image/png",
          url: `data:image/png;base64,${png.toString("base64")}`,
          providerMetadata: { google: { thought: true } },
        },
        // A later draft with no bytes to keep does not replace it.
        {
          type: "file",
          mediaType: "image/png",
          url: "https://example.com/draft.png",
          providerMetadata: { google: { thought: true } },
        },
      ],
    };
    const sink = new GeneratedImageSink();

    const kept = await keepGeneratedImages({
      message,
      organizationId: agent.organizationId,
      userId: user.id,
      agentName: "Nano Banana",
      sink,
    });

    expect(kept).toHaveLength(1);
    expect(kept[0].data).toEqual(png);
    expect(sink.list()).toEqual(kept);
    expect(message.parts).toEqual([
      {
        type: "text",
        text: `[Image ${kept[0].filename} was attached to the reply.]`,
      },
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

describe("LiveImageFilter", () => {
  test("shows the last draft of a run stopped before its answer", () => {
    const live = new LiveImageFilter();
    const draft = {
      type: "file" as const,
      mediaType: "image/png",
      url: `data:image/png;base64,${png.toString("base64")}`,
      providerMetadata: { google: { thought: true } },
    };

    expect(live.filter(draft)).toEqual([]);
    expect(live.filter({ type: "abort" })).toEqual([draft, { type: "abort" }]);
  });

  test("shows the same picture once, however its data URL is written", () => {
    const live = new LiveImageFilter();
    const base64 = png.toString("base64");
    const first = {
      type: "file" as const,
      mediaType: "image/png",
      url: `data:image/png;base64,${base64}`,
    };

    expect(live.filter(first)).toEqual([first]);
    expect(
      live.filter({
        type: "file",
        mediaType: "image/png",
        url: `data:;base64,${base64}`,
      }),
    ).toEqual([]);
  });
});
