import { gunzipSync, gzipSync } from "node:zlib";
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

describe("PUT /api/session-uploads/sessions/:clientId/:sessionId/files", () => {
  let app: FastifyInstanceWithZod;
  let token: string;
  const transcript = sessionFile("s1.jsonl", '{"type":"user"}\n');
  beforeEach(async ({ makeUser, makeOrganization }) => {
    app = await sessionUploadApp();
    const organizationId = (await makeOrganization()).id;
    ({ token } = await connectedClient({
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
    const stranger = await connectedClient({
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
