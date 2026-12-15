import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { withDbTransaction } from "@/database";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import ConnectionSetupModel from "@/models/connection-setup";
import { mintRevokeToken } from "@/services/connect-tickets";
import routes from "./session-upload.routes";

/** The routes, with no session: the program signs its calls with a token. */
export async function sessionUploadApp(): Promise<FastifyInstanceWithZod> {
  const app = createFastifyInstance();
  await app.register(routes);
  return app;
}

/**
 * A client that the person connected on a computer: a redeemed setup and the
 * token its receipt keeps.
 */
export async function connectedClient(params: {
  organizationId: string;
  userId: string;
}): Promise<{ setupId: string; token: string }> {
  const { setup, rawToken } = await ConnectionSetupModel.create({
    organizationId: params.organizationId,
    userId: params.userId,
    clientId: "claude-code",
    platform: "windows",
    deviceName: "work-laptop",
    baseUrl: "http://localhost:3000/v1",
    expiresAt: new Date(Date.now() + 900_000),
  });
  const claimed = await ConnectionSetupModel.claimByToken({ rawToken });
  if (!claimed) throw new Error("setup was not claimed");
  const { token, hash } = mintRevokeToken();
  await withDbTransaction((tx) =>
    ConnectionSetupModel.setRevokeTokenHash({
      id: setup.id,
      revokeTokenHash: hash,
      tx,
    }),
  );
  return { setupId: setup.id, token };
}

/** A file of a session as the program announces it, with its gzip. */
export function sessionFile(path: string, text: string) {
  const bytes = Buffer.from(text);
  return {
    entry: { path, size: bytes.length, sha256: sha256(text) },
    gzip: gzipSync(bytes),
  };
}

export function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

/** A session's metadata, with the files it has. */
export function sessionBody(
  files: Array<{ path: string; size: number; sha256: string }>,
) {
  return {
    repo: "git@example.com:org/demo.git",
    project: "demo",
    title: "Fix the build",
    startedAt: "2026-12-01T10:00:00Z",
    endedAt: "2026-12-01T11:00:00Z",
    checkout: "~/code/demo",
    files,
  };
}

export function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}
