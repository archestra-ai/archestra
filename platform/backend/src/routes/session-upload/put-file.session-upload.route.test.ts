import { gunzipSync, gzipSync } from "node:zlib";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import NocturneUserSettingsModel from "@/models/nocturne-user-settings";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import {
  bearer,
  signedInDevice,
  sessionBody,
  sessionFile,
  sessionUploadApp,
} from "./session-upload.test-helpers";

describe("PUT /api/session-uploads/sessions/:clientId/:sessionId/files", () => {
  let app: FastifyInstanceWithZod;
  let token: string;
  const transcript = sessionFile("s1.jsonl", '{"type":"user"}\n');
  beforeEach(async ({ makeUser, makeOrganization }) => {
    app = await sessionUploadApp();
    const organizationId = (await makeOrganization()).id;
    ({ token } = await signedInDevice({
      organizationId,
      userId: (await makeUser()).id,
    }));
    const announced = await app.inject({
      method: "PUT",
      url: "/api/session-uploads/sessions/claude-code/s1",
      headers: bearer(token),
      payload: sessionBody([transcript.entry]),
    });
    expect(announced.statusCode, announced.body).toBe(200);
  });
  afterEach(async () => {
    await app.close();
  });

  const finish = () =>
    app.inject({
      method: "PUT",
      url: "/api/session-uploads/setup",
      headers: bearer(token),
      payload: { items: [] },
    });

  test("waits for the end of the upload and enqueues once across retries", async () => {
    const tasks = async () =>
      (await db.select().from(schema.tasksTable)).filter(
        (t) => t.taskType === "nocturne_onboarding",
      );
    const needsSetup = async () =>
      (
        await app.inject({
          method: "GET",
          url: "/api/session-uploads/state",
          headers: bearer(token),
        })
      ).json().needsSetup;
    const [session] = await db.select().from(schema.codingSessionsTable);
    const owner = {
      organizationId: session.organizationId,
      userId: session.userId,
    };
    await NocturneUserSettingsModel.put({
      ...owner,
      instructions: "Keep skills short.",
    });
    await put({ path: "s1.jsonl", gzip: gzipSync("wrong bytes") });
    await finish();
    expect(await tasks()).toHaveLength(0);
    expect(await needsSetup()).toBe(true);
    const response = await put({ path: "s1.jsonl", gzip: transcript.gzip });
    expect(response.statusCode).toBe(200);
    expect(await tasks()).toHaveLength(0);
    expect(await needsSetup()).toBe(true);
    const replies = await Promise.all([finish(), finish()]);
    for (const reply of replies) expect(reply.statusCode, reply.body).toBe(200);
    expect(await tasks()).toMatchObject([
      { status: "pending", payload: owner },
    ]);
    expect(await needsSetup()).toBe(false);
    expect(await NocturneUserSettingsModel.find(owner)).toMatchObject({
      firstTranscriptAt: expect.any(Date),
      instructions: "Keep skills short.",
    });
  });

  test("companion files alone do not count as a first upload", async () => {
    const child = sessionFile("s1/subagents/child.jsonl", "child");
    const announced = await app.inject({
      method: "PUT",
      url: "/api/session-uploads/sessions/claude-code/s1",
      headers: bearer(token),
      payload: sessionBody([child.entry, transcript.entry]),
    });
    expect(announced.statusCode).toBe(200);
    const uploaded = await put({
      path: child.entry.path,
      sha256: child.entry.sha256,
      gzip: child.gzip,
    });
    expect(uploaded.statusCode).toBe(200);
    expect((await finish()).statusCode).toBe(200);
    expect(await db.$count(schema.nocturneUserSettingsTable)).toBe(0);
  });

  test("keeps the gzip of a file the session named", async () => {
    const response = await put({ path: "s1.jsonl", gzip: transcript.gzip });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual(transcript.entry);
    const [file] = await db.select().from(schema.codingSessionFilesTable);
    expect(gunzipSync(file.data).toString()).toBe('{"type":"user"}\n');
  });

  test("refuses a file the session did not name, a hash it did not name, and bytes that do not match", async () => {
    const other = sessionFile("s1.jsonl", "something else\n");
    const cases = [
      { path: "s2.jsonl", gzip: transcript.gzip, status: 404 },
      {
        path: "s1.jsonl",
        gzip: other.gzip,
        sha256: other.entry.sha256,
        status: 422,
      },
      { path: "s1.jsonl", gzip: other.gzip, status: 422 },
      { path: "s1.jsonl", gzip: Buffer.from("not a gzip"), status: 422 },
    ];
    for (const { status, ...call } of cases) {
      const response = await put(call);
      expect(response.statusCode, response.body).toBe(status);
    }
    expect(await db.select().from(schema.codingSessionFilesTable)).toEqual([]);
  });

  test("refuses a file of a session the caller did not upload", async ({
    makeUser,
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const stranger = await signedInDevice({
      organizationId,
      userId: (await makeUser()).id,
    });
    const response = await put({
      path: "s1.jsonl",
      gzip: gzipSync(Buffer.from('{"type":"user"}\n')),
      token: stranger.token,
    });
    expect(response.statusCode, response.body).toBe(404);
  });

  function put(params: {
    path: string;
    gzip: Buffer;
    sha256?: string;
    token?: string;
  }) {
    return app.inject({
      method: "PUT",
      url: `/api/session-uploads/sessions/claude-code/s1/files?path=${encodeURIComponent(params.path)}`,
      headers: {
        ...bearer(params.token ?? token),
        "content-type": "application/gzip",
        "x-archestra-sha256": params.sha256 ?? transcript.entry.sha256,
      },
      payload: params.gzip,
    });
  }
});
