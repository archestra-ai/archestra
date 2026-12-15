import { eq } from "drizzle-orm";
import config from "@/config";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import {
  bearer,
  connectedClient,
  sessionBody,
  sessionFile,
  sessionUploadApp,
} from "./session-upload.test-helpers";

describe("PUT /api/session-uploads/sessions/:clientId/:sessionId", () => {
  let app: FastifyInstanceWithZod;
  const dreamerWasOn = config.dreamer.enabled;
  beforeEach(async () => {
    app = await sessionUploadApp();
  });
  afterEach(async () => {
    config.dreamer.enabled = dreamerWasOn;
    await app.close();
  });

  test("names the files to send; a changed file is sent again and a file the session lost goes", async ({
    makeUser,
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const user = await makeUser();
    const client = await connectedClient({ organizationId, userId: user.id });
    const transcript = sessionFile("s1.jsonl", "one\n");
    const result = sessionFile("s1/tool-results/r.txt", "out");

    const first = await putSession(client.token, [
      transcript.entry,
      result.entry,
    ]);
    expect(first.json()).toEqual({
      missing: ["s1.jsonl", "s1/tool-results/r.txt"],
    });
    for (const file of [transcript, result]) {
      await putFile(client.token, file);
    }

    // The transcript grew, and the tool result is gone.
    const grown = sessionFile("s1.jsonl", "one\ntwo\n");
    const second = await putSession(client.token, [grown.entry]);
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json()).toEqual({ missing: ["s1.jsonl"] });

    const stored = await db
      .select({
        path: schema.codingSessionFilesTable.path,
        sha256: schema.codingSessionFilesTable.sha256,
      })
      .from(schema.codingSessionFilesTable);
    expect(stored).toEqual([
      { path: "s1.jsonl", sha256: transcript.entry.sha256 },
    ]);
    const [session] = await db.select().from(schema.codingSessionsTable);
    expect(session).toMatchObject({
      organizationId,
      userId: user.id,
      connectionSetupId: client.setupId,
      clientId: "claude-code",
      sessionId: "s1",
      repo: "git@example.com:org/demo.git",
      project: "demo",
      checkout: "~/code/demo",
      files: [grown.entry],
    });
  });

  test("queues the dreamer's review of a complete session only where the dreamer is on", async ({
    makeUser,
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const client = await connectedClient({
      organizationId,
      userId: (await makeUser()).id,
    });
    const transcript = sessionFile("s1.jsonl", "one\n");

    config.dreamer.enabled = false;
    await putSession(client.token, [transcript.entry]);
    await putFile(client.token, transcript);
    expect(await reviewsQueued()).toBe(0);

    config.dreamer.enabled = true;
    // Sent again with nothing missing: the session is complete.
    const again = await putSession(client.token, [transcript.entry]);
    expect(again.json()).toEqual({ missing: [] });
    expect(await reviewsQueued()).toBe(1);
  });

  test("refuses a path that leaves the session's folder and a list that names a file twice", async ({
    makeUser,
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const client = await connectedClient({
      organizationId,
      userId: (await makeUser()).id,
    });
    const file = sessionFile("s1.jsonl", "one\n");
    for (const files of [
      [{ ...file.entry, path: "../other/s2.jsonl" }],
      [{ ...file.entry, path: "/etc/passwd" }],
      [file.entry, file.entry],
    ]) {
      const response = await putSession(client.token, files);
      expect(response.statusCode, response.body).toBe(400);
    }
  });

  async function putSession(
    token: string,
    files: Array<{ path: string; size: number; sha256: string }>,
  ) {
    return app.inject({
      method: "PUT",
      url: "/api/session-uploads/sessions/claude-code/s1",
      headers: bearer(token),
      payload: sessionBody(files),
    });
  }

  async function putFile(token: string, file: ReturnType<typeof sessionFile>) {
    const response = await app.inject({
      method: "PUT",
      url: `/api/session-uploads/sessions/claude-code/s1/files?path=${encodeURIComponent(file.entry.path)}`,
      headers: {
        ...bearer(token),
        "content-type": "application/gzip",
        "x-archestra-sha256": file.entry.sha256,
      },
      payload: file.gzip,
    });
    expect(response.statusCode, response.body).toBe(200);
  }

  async function reviewsQueued() {
    const tasks = await db
      .select()
      .from(schema.tasksTable)
      .where(eq(schema.tasksTable.taskType, "coding_session_mine"));
    return tasks.length;
  }
});
