import { gunzipSync, gzipSync } from "node:zlib";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { AUTO_RUN_SESSIONS } from "@/services/nocturne";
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

  describe("starting a nocturne run", () => {
    test("queues a run over all sessions when the person's 50th session since the last run arrives", async () => {
      await earlierSessions(AUTO_RUN_SESSIONS - 2);
      await upload("s1");
      expect(await runs()).toEqual([]);

      await upload("s2");
      expect(await runs()).toMatchObject([
        { status: "queued", sessionsLimit: null },
      ]);
      // It waits for the rest of the upload before it starts.
      const [task] = await db.select().from(schema.tasksTable);
      expect(task.scheduledFor.getTime()).toBeGreaterThan(Date.now());

      // The count starts again from that run.
      await upload("s3");
      expect(await runs()).toHaveLength(1);
    });

    test("does not count sessions other people uploaded", async ({
      makeUser,
    }) => {
      await earlierSessions(AUTO_RUN_SESSIONS, (await makeUser()).id);
      await upload("s1");
      expect(await runs()).toEqual([]);
    });

    /** Sessions the person (or `userId`) uploaded before, each with its transcript. */
    async function earlierSessions(count: number, userId?: string) {
      const [mine] = await db.select().from(schema.codingSessionsTable);
      const rows = await db
        .insert(schema.codingSessionsTable)
        .values(
          Array.from({ length: count }, (_, n) => ({
            organizationId: mine.organizationId,
            userId: userId ?? mine.userId,
            clientId: mine.clientId,
            sessionId: `earlier-${n}`,
            repo: "",
            project: "demo",
            title: "",
            files: [],
          })),
        )
        .returning();
      await db.insert(schema.codingSessionFilesTable).values(
        rows.map((row) => ({
          codingSessionId: row.id,
          path: `${row.sessionId}.jsonl`,
          size: transcript.entry.size,
          sha256: transcript.entry.sha256,
          data: transcript.gzip,
        })),
      );
    }

    /** Announce a session and send its transcript. */
    async function upload(sessionId: string) {
      const file = sessionFile(`${sessionId}.jsonl`, '{"type":"user"}\n');
      for (const [suffix, extra] of [
        ["", { payload: sessionBody([file.entry]) }],
        [
          `/files?path=${sessionId}.jsonl`,
          {
            payload: file.gzip,
            headers: {
              ...bearer(token),
              "content-type": "application/gzip",
              "x-archestra-sha256": file.entry.sha256,
            },
          },
        ],
      ] as const) {
        const response = await app.inject({
          method: "PUT",
          url: `/api/session-uploads/sessions/claude-code/${sessionId}${suffix}`,
          headers: bearer(token),
          ...extra,
        });
        expect(response.statusCode, response.body).toBe(200);
      }
    }

    function runs() {
      return db.select().from(schema.nocturneRunsTable);
    }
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
