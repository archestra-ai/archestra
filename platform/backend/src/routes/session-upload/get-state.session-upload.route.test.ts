import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import {
  bearer,
  signedInDevice,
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
    const alice = await signedInDevice({
      organizationId,
      userId: (await makeUser()).id,
    });
    const bob = await signedInDevice({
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
      needsSetup: true,
    });
  });

  test("refuses a call with no key, an unknown one, or the key of a device that signed in again", async ({
    makeUser,
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const before = await signedInDevice({ organizationId, userId });
    // A user has one device: a new sign-in ends the key of the one before.
    await signedInDevice({ organizationId, userId });

    for (const headers of [
      {},
      bearer("archestra_cst_not_a_device_key"),
      bearer("archestra_dev_unknown"),
      bearer(before.token),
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
