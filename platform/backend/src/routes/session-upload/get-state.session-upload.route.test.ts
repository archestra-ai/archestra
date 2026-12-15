import { withDbTransaction } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import ConnectionSetupModel from "@/models/connection-setup";
import { sha256Hex } from "@/services/connect-tickets";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import {
  bearer,
  connectedClient,
  sessionBody,
  sessionFile,
  sessionUploadApp,
} from "./session-upload.test-helpers";

describe("GET /api/session-uploads/state", () => {
  let app: FastifyInstanceWithZod;
  beforeEach(async () => {
    app = await sessionUploadApp();
  });
  afterEach(async () => {
    await app.close();
  });

  test("gives the caller's sessions with the files the deployment has, and no one else's", async ({
    makeUser,
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const alice = await connectedClient({
      organizationId,
      userId: (await makeUser()).id,
    });
    const bob = await connectedClient({
      organizationId,
      userId: (await makeUser()).id,
    });
    const transcript = sessionFile("s1.jsonl", '{"type":"user"}\n');
    const subagent = sessionFile("s1/subagents/a.jsonl", "{}\n");
    for (const client of [alice, bob]) {
      await app.inject({
        method: "PUT",
        url: "/api/session-uploads/sessions/claude-code/s1",
        headers: bearer(client.token),
        payload: sessionBody([transcript.entry, subagent.entry]),
      });
    }
    // Only the transcript arrived.
    const sent = await app.inject({
      method: "PUT",
      url: "/api/session-uploads/sessions/claude-code/s1/files?path=s1.jsonl",
      headers: {
        ...bearer(alice.token),
        "content-type": "application/gzip",
        "x-archestra-sha256": transcript.entry.sha256,
      },
      payload: transcript.gzip,
    });
    expect(sent.statusCode, sent.body).toBe(200);

    const response = await app.inject({
      method: "GET",
      url: "/api/session-uploads/state",
      headers: bearer(alice.token),
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual({
      sessions: [
        { clientId: "claude-code", sessionId: "s1", files: [transcript.entry] },
      ],
      setup: [],
    });
  });

  test("refuses a call with no token, an unknown one, or one of a revoked setup", async ({
    makeUser,
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const client = await connectedClient({
      organizationId,
      userId: (await makeUser()).id,
    });
    await withDbTransaction((tx) =>
      ConnectionSetupModel.revokeByRevokeTokenHash({
        revokeTokenHash: sha256Hex(client.token),
        tx,
      }),
    );

    for (const headers of [
      {},
      bearer("archestra_cst_unknown"),
      bearer(client.token),
    ]) {
      const response = await app.inject({
        method: "GET",
        url: "/api/session-uploads/state",
        headers,
      });
      expect(response.statusCode, response.body).toBe(401);
    }
  });
});
