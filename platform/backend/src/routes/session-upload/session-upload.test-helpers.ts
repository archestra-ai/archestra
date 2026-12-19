import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { signInTestComputer } from "@/test/desktop-mcp";
import routes from "./session-upload.routes";

/** The routes, with no session: the program signs its calls with a device token. */
export async function sessionUploadApp(): Promise<FastifyInstanceWithZod> {
  const app = createFastifyInstance();
  await app.register(routes);
  return app;
}

/**
 * A computer whose `archestra` program the person signed in: its device and
 * a `device` token of its sign-in.
 */
export async function signedInDevice(params: {
  organizationId: string;
  userId: string;
}): Promise<{ deviceId: string; token: string }> {
  const signedIn = await signInTestComputer({
    ...params,
    name: "work-laptop",
    platform: "windows",
  });
  return { deviceId: signedIn.device.id, token: signedIn.deviceToken };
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
