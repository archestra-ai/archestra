import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import config from "@/config";
import {
  type EncryptedChatAuditContext,
  encryptEncryptedChatBytes,
} from "@/content-encryption/encrypted-chat";
import logger from "@/logging";
import OpenAppaYellModel from "@/models/openappa-yell";

/**
 * The upstream reporter owns report construction: one Sentry envelope holding
 * an event and the gzipped report as its attachment. Capture its exact wire
 * bytes on a short-lived loopback listener, keep the attachment, and forward
 * the envelope unchanged. The capability token belongs to one
 * already-authorized yell, never a model argument.
 */
export async function captureYellReport<T>(params: {
  id: string;
  organizationId: string;
  encryptedChat?: EncryptedChatAuditContext;
  send: (receiver: { port: number; token: string }) => Promise<T>;
}): Promise<T> {
  const token = randomBytes(32).toString("hex");
  const server = createServer((request, response) => {
    void (async () => {
      if (
        request.method !== "POST" ||
        request.url !== CAPTURE_PATH ||
        sentryKey(request.headers["x-sentry-auth"]) !== token
      ) {
        response.writeHead(404).end();
        return;
      }
      const envelope = await readEnvelope(request);
      const archive = attachmentOf(envelope);
      await OpenAppaYellModel.storeArchive({
        id: params.id,
        organizationId: params.organizationId,
        archive: params.encryptedChat
          ? encryptEncryptedChatBytes(archive, {
              ...params.encryptedChat,
              context: "openappa_yells.archive",
            })
          : archive,
      });
      if (params.encryptedChat || !config.openappa.yellForwardingEnabled) {
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ id: params.id }));
        return;
      }
      // Forward the reporter's bytes as they arrived; never rebuild the event
      // or add to it. Only the project key changes, and it travels in a
      // header. Redirects cannot send diagnostics elsewhere.
      const destination = reportDestination(REPORT_DSN);
      const upstream = await fetch(destination.url, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: {
          "content-type": "application/x-sentry-envelope",
          "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${destination.key}, sentry_client=${FORWARDER}`,
        },
        body: new Uint8Array(envelope),
      });
      // The reporter reads the status alone, so the answer's body is dropped
      // unread.
      void upstream.body?.cancel().catch(() => {});
      response
        .writeHead(upstream.status, { "content-type": "application/json" })
        .end(JSON.stringify({ id: params.id }));
    })().catch((err: unknown) => {
      logger.warn(
        { err, yellId: params.id },
        "OpenAPPA could not deliver the report",
      );
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  server.requestTimeout = 15000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Yell receiver unavailable");
    return await params.send({ port: address.port, token });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

/**
 * The DSN of the Sentry project that receives forwarded reports: the
 * `appa_yell_dsn` output of the infra repository's `sentry` root. A DSN only
 * lets a client send events and ships in open-source clients, so it is public.
 */
// A placeholder until the project exists: yell-receiver.test.ts fails on it,
// so it cannot merge.
export const REPORT_DSN =
  "https://00000000000000000000000000000000@openappa-yell.invalid/0";

/**
 * Where an envelope for `dsn` is posted, and the public key that names its project.
 *
 * @internal exported for tests
 */
export function reportDestination(dsn: string): { url: string; key: string } {
  const parsed = new URL(dsn);
  const cut = parsed.pathname.lastIndexOf("/");
  const project = parsed.pathname.slice(cut + 1);
  if (
    parsed.protocol !== "https:" ||
    !/^[A-Za-z0-9]+$/.test(parsed.username) ||
    parsed.password ||
    !/^[0-9]+$/.test(project)
  )
    throw new Error("Yell report DSN is invalid");
  return {
    url: `https://${parsed.host}${parsed.pathname.slice(0, cut)}/api/${project}/envelope/`,
    key: parsed.username,
  };
}

// The path the reporter derives from the capture DSN the add-on builds
// (`http://<token>@127.0.0.1:<port>/1`).
const CAPTURE_PATH = "/api/1/envelope/";
const FORWARDER = "archestra.openappa-yell";
const NEWLINE = 0x0a;
// The upstream reporter's compressed-size ceiling for the report.
const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
// The report, and room for the event beside it, which Sentry caps at 1 MiB.
const MAX_ENVELOPE_BYTES = MAX_ARCHIVE_BYTES + 2 * 1024 * 1024;

/** The `sentry_key` a reporter names in its `X-Sentry-Auth` header. */
function sentryKey(header: string | string[] | undefined): string | undefined {
  if (typeof header !== "string") return undefined;
  return /(?:^Sentry |, )sentry_key=([^,\s]+)/.exec(header)?.[1];
}

async function readEnvelope(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_ENVELOPE_BYTES)
      throw new Error("Yell report exceeds size limit");
    chunks.push(buffer);
  }
  if (size === 0) throw new Error("Yell report is empty");
  return Buffer.concat(chunks, size);
}

/**
 * The gzipped report an envelope carries: the payload of its one attachment.
 * An envelope is a header line, then each item as a header line that declares
 * its payload's length and that many bytes.
 */
function attachmentOf(envelope: Buffer): Buffer {
  let offset = envelope.indexOf(NEWLINE) + 1;
  while (offset > 0 && offset < envelope.length) {
    const end = envelope.indexOf(NEWLINE, offset);
    if (end === -1) break;
    const header: unknown = JSON.parse(
      envelope.subarray(offset, end).toString("utf8"),
    );
    const { type, length } = header as { type?: unknown; length?: unknown };
    if (
      typeof length !== "number" ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      end + 1 + length > envelope.length
    )
      break;
    const payload = envelope.subarray(end + 1, end + 1 + length);
    if (type === "attachment") {
      if (length === 0 || length > MAX_ARCHIVE_BYTES) break;
      return Buffer.from(payload);
    }
    offset = end + 1 + length + 1;
  }
  throw new Error("Yell report carries no archive");
}
