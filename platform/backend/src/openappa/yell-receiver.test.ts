import { randomBytes, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { HttpResponse, http } from "msw";
import { afterEach, vi } from "vitest";
import config from "@/config";
import { decryptEncryptedChatBytes } from "@/content-encryption/encrypted-chat";
import OpenAppaYellModel from "@/models/openappa-yell";
import { expect, test } from "@/test";
import { useMswServer } from "@/test/msw";
import {
  captureYellReport,
  REPORT_DSN,
  reportDestination,
} from "./yell-receiver";

// Bypass the upstream HTTP mock for the real short-lived loopback listener.
const realFetch = globalThis.fetch;
const server = useMswServer();

afterEach(() => vi.restoreAllMocks());

const REPORT_URL = reportDestination(REPORT_DSN).url;

/** One envelope as the native reporter writes it: an event, then the report. */
function envelopeOf(archive: Buffer): Buffer {
  const event = Buffer.from(
    JSON.stringify({
      event_id: "0".repeat(32),
      message: { formatted: "A confusing block" },
      sdk: { name: "appa.yell", settings: { infer_ip: "never" } },
    }),
  );
  return Buffer.concat([
    Buffer.from(`${JSON.stringify({ event_id: "0".repeat(32) })}\n`),
    Buffer.from(`${JSON.stringify({ type: "event", length: event.length })}\n`),
    event,
    Buffer.from(
      `\n${JSON.stringify({ type: "attachment", length: archive.length, filename: "report.json.gz" })}\n`,
    ),
    archive,
    Buffer.from("\n"),
  ]);
}

const captureUrl = (port: number) => `http://127.0.0.1:${port}/api/1/envelope/`;
const captureAuth = (token: string) =>
  `Sentry sentry_version=7, sentry_key=${token}, sentry_client=appa.yell/1.0.0`;

test("the report destination is the openappa-yell project's DSN", () => {
  const { url, key } = reportDestination(REPORT_DSN);
  expect(new URL(url).hostname).toMatch(/\.sentry\.io$/);
  expect(url).toMatch(/\/api\/[1-9][0-9]*\/envelope\/$/);
  expect(key).toMatch(/^[0-9a-f]{32}$/);
  expect(key).not.toMatch(/^0+$/);
});

test("a destination is an HTTPS DSN with a public key and a project", () => {
  expect(reportDestination("https://abc123@o1.ingest.de.sentry.io/42")).toEqual(
    {
      url: "https://o1.ingest.de.sentry.io/api/42/envelope/",
      key: "abc123",
    },
  );
  for (const invalid of [
    "http://abc123@o1.ingest.de.sentry.io/42",
    "https://o1.ingest.de.sentry.io/42",
    "https://abc123:secret@o1.ingest.de.sentry.io/42",
    "https://abc123@o1.ingest.de.sentry.io/project",
  ]) {
    expect(() => reportDestination(invalid)).toThrow();
  }
});

test.for(
  [false, true].flatMap((analytics) =>
    [false, true].flatMap((forwarding) =>
      [false, true].map((encrypted) => ({ analytics, forwarding, encrypted })),
    ),
  ),
)(
  "stores reports and forwards only with explicit consent ($analytics, $forwarding, encrypted=$encrypted)",
  async ({ analytics, forwarding, encrypted }, { makeOrganization }) => {
    config.analytics.enabled = analytics;
    config.openappa.yellForwardingEnabled = forwarding;
    const organizationId = (await makeOrganization()).id;
    const encryptedChat = encrypted
      ? { conversationId: randomUUID(), dek: randomBytes(32) }
      : undefined;
    const yell = await OpenAppaYellModel.record({
      organizationId,
      callerId: "user:test",
      sessionId: encryptedChat?.conversationId ?? randomUUID(),
      toolCallId: randomUUID(),
      message: "A confusing block",
      withTrajectory: true,
    });
    // The host forwards only the native reporter's bytes. It adds no caller
    // identity, database metadata, environment variables, or credentials.
    const archive = gzipSync(
      JSON.stringify({
        schema: "openappa.yell.v1",
        message: yell.message,
        trajectory: { facts: [], runtime_events: [] },
      }),
    );
    const envelope = envelopeOf(archive);
    const received: { body: Buffer; headers: Record<string, string> }[] = [];
    server.use(
      http.post(REPORT_URL, async ({ request }) => {
        received.push({
          body: Buffer.from(await request.arrayBuffer()),
          headers: Object.fromEntries(request.headers),
        });
        return HttpResponse.json({ id: "external-event" });
      }),
    );
    const shouldForward = forwarding && !encrypted;
    await captureYellReport({
      id: yell.id,
      organizationId,
      encryptedChat,
      send: async ({ port, token }) => {
        const result = await realFetch(captureUrl(port), {
          method: "POST",
          headers: {
            "content-type": "application/x-sentry-envelope",
            "x-sentry-auth": captureAuth(token),
            authorization: "Bearer fixture-token-must-stay-local",
            cookie: "fixture-session=must-stay-local",
            "x-private-header": "must-stay-local",
          },
          body: new Uint8Array(envelope),
        });
        expect(result.status).toBe(200);
        expect(await result.json()).toEqual({ id: yell.id });
      },
    });
    const stored = await OpenAppaYellModel.findArchive({
      id: yell.id,
      organizationId,
    });
    if (encryptedChat) {
      expect(stored).not.toEqual(archive);
      if (!stored) throw new Error("Missing encrypted report");
      expect(
        decryptEncryptedChatBytes(stored, {
          ...encryptedChat,
          context: "openappa_yells.archive",
        }),
      ).toEqual(archive);
    } else {
      expect(stored).toEqual(archive);
    }
    expect(received).toHaveLength(shouldForward ? 1 : 0);
    if (shouldForward) {
      expect(received[0]?.body).toEqual(envelope);
      expect(received[0]?.headers).toEqual(
        expect.objectContaining({
          "content-type": "application/x-sentry-envelope",
          "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${reportDestination(REPORT_DSN).key}, sentry_client=archestra.openappa-yell`,
        }),
      );
      // The capture capability and the caller's own headers stay local.
      expect(JSON.stringify(received[0]?.headers)).not.toContain(
        "must-stay-local",
      );
      expect(JSON.stringify(received[0]?.headers)).not.toContain("appa.yell/");
    }
    expect(config.analytics.enabled).toBe(analytics);
  },
);

test.for(["unavailable", "network", "redirect", "timeout"])(
  "keeps the archive after upstream %s and rejects another capture capability",
  async (failure, { makeOrganization }) => {
    config.analytics.enabled = false;
    config.openappa.yellForwardingEnabled = true;
    const organizationId = (await makeOrganization()).id;
    const yell = await OpenAppaYellModel.record({
      organizationId,
      callerId: "user:test",
      sessionId: randomUUID(),
      toolCallId: randomUUID(),
      message: "Blocked",
      withTrajectory: false,
    });
    const archive = gzipSync("{}");
    const envelope = envelopeOf(archive);
    let forwards = 0;
    let redirected = 0;
    if (failure === "timeout") {
      const realTimeout = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        expect(ms).toBe(8000);
        return realTimeout(10);
      });
    }
    server.use(
      http.post(REPORT_URL, async () => {
        forwards++;
        if (failure === "network") return HttpResponse.error();
        if (failure === "redirect")
          return HttpResponse.redirect("https://reports.example.com/redirect");
        if (failure === "timeout")
          await new Promise((resolve) => setTimeout(resolve, 50));
        return new HttpResponse("unavailable", { status: 503 });
      }),
      http.post("https://reports.example.com/redirect", () => {
        redirected++;
        return HttpResponse.json({ receipt_id: "unexpected" });
      }),
    );
    await captureYellReport({
      id: yell.id,
      organizationId,
      send: async ({ port, token }) => {
        for (const auth of [captureAuth("0".repeat(64)), undefined]) {
          const wrong = await realFetch(captureUrl(port), {
            method: "POST",
            headers: auth ? { "x-sentry-auth": auth } : {},
            body: new Uint8Array(envelope),
          });
          expect(wrong.status).toBe(404);
        }
        const elsewhere = await realFetch(`http://127.0.0.1:${port}/${token}`, {
          method: "POST",
          headers: { "x-sentry-auth": captureAuth(token) },
          body: new Uint8Array(envelope),
        });
        expect(elsewhere.status).toBe(404);
        const result = await realFetch(captureUrl(port), {
          method: "POST",
          headers: { "x-sentry-auth": captureAuth(token) },
          body: new Uint8Array(envelope),
        });
        expect(result.status).toBe(failure === "unavailable" ? 503 : 500);
      },
    });
    expect(forwards).toBe(1);
    expect(redirected).toBe(0);
    expect(
      await OpenAppaYellModel.findArchive({ id: yell.id, organizationId }),
    ).toEqual(archive);
  },
);

test("refuses a capture that carries no report and stores nothing", async ({
  makeOrganization,
}) => {
  config.openappa.yellForwardingEnabled = true;
  const organizationId = (await makeOrganization()).id;
  const yell = await OpenAppaYellModel.record({
    organizationId,
    callerId: "user:test",
    sessionId: randomUUID(),
    toolCallId: randomUUID(),
    message: "Blocked",
    withTrajectory: false,
  });
  let forwards = 0;
  server.use(
    http.post(REPORT_URL, () => {
      forwards++;
      return HttpResponse.json({ id: "unexpected" });
    }),
  );
  const whole = envelopeOf(gzipSync("{}"));
  const withoutAttachment = Buffer.from(
    `${JSON.stringify({ event_id: "0".repeat(32) })}\n${JSON.stringify({ type: "event", length: 2 })}\n{}\n`,
  );
  await captureYellReport({
    id: yell.id,
    organizationId,
    send: async ({ port, token }) => {
      for (const body of [
        withoutAttachment,
        // The attachment declares more bytes than the envelope holds.
        whole.subarray(0, whole.length - 8),
        Buffer.from("not an envelope"),
      ]) {
        const result = await realFetch(captureUrl(port), {
          method: "POST",
          headers: { "x-sentry-auth": captureAuth(token) },
          body: new Uint8Array(body),
        });
        expect(result.status).toBe(500);
      }
    },
  });
  expect(forwards).toBe(0);
  expect(
    await OpenAppaYellModel.findArchive({ id: yell.id, organizationId }),
  ).toBeNull();
});
