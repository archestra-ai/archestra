import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import logger from "@/logging";
import AgentSetupItemModel from "@/models/agent-setup-item";
import CodingSessionModel from "@/models/coding-session";
import DesktopDeviceModel from "@/models/desktop-device";
import { deviceOfCliGrantToken } from "@/services/desktop-mcp/desktop-device-grant-auth";
import {
  DESKTOP_DEVICE_KEY_PREFIX,
  desktopTunnelService,
} from "@/services/desktop-mcp/desktop-tunnel";
import { nocturneService } from "@/services/nocturne";
import { softDeletedUsers } from "@/services/soft-deleted-users";
import { ApiError } from "@/types";
import {
  type AgentSetupItemInput,
  type CodingSessionClientId,
  type PutCodingSessionBody,
  SESSION_FILE_SIZE_MAX,
  type SessionUploadState,
} from "@/types/session-upload";

/**
 * The coding sessions, rule files and skills that a person's `archestra`
 * program uploads. The program signs each call with its device key, which
 * the sign-in of the computer gave it (the MCP bridge's sign-in): it needs no
 * connected client. The session belongs to the device's person, and only
 * they read it.
 */
class SessionUploadService {
  /** The person and the device of the `Authorization: Bearer` device key. */
  async caller(authorization: string | undefined): Promise<Caller> {
    const key = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
    if (!key) {
      throw new ApiError(401, NO_KEY);
    }
    // A device key, or a `connect` token of the CLI grant of the person's
    // `archestra` program, which holds no device key then.
    const device = key.startsWith(DESKTOP_DEVICE_KEY_PREFIX)
      ? await DesktopDeviceModel.findByKeyHash(
          desktopTunnelService.hashDeviceKey(key),
        )
      : await deviceOfCliGrantToken(key);
    if (!device) throw new ApiError(401, UNKNOWN_KEY);
    if (await softDeletedUsers.isSoftDeleted(device.userId)) {
      throw new ApiError(403, DEACTIVATED);
    }
    return {
      owner: { organizationId: device.organizationId, userId: device.userId },
      desktopDeviceId: device.id,
    };
  }

  /** What the deployment has of the person: the files of each session and of the setup. */
  async state(caller: Caller): Promise<SessionUploadState> {
    const [sessions, setup] = await Promise.all([
      CodingSessionModel.findState(caller.owner),
      AgentSetupItemModel.findHashes(caller.owner),
    ]);
    return { sessions, setup };
  }

  /** Stores a session's metadata; returns the files to send. */
  async putSession(params: {
    caller: Caller;
    clientId: CodingSessionClientId;
    sessionId: string;
    body: PutCodingSessionBody;
  }): Promise<string[]> {
    const missing = await CodingSessionModel.upsert({
      owner: params.caller.owner,
      desktopDeviceId: params.caller.desktopDeviceId,
      clientId: params.clientId,
      sessionId: params.sessionId,
      body: params.body,
    });
    return missing;
  }

  /**
   * Stores one file of a session from its gzip. The file must be one that
   * the session named, at the hash it named.
   */
  async putFile(params: {
    caller: Caller;
    clientId: CodingSessionClientId;
    sessionId: string;
    path: string;
    sha256: string | undefined;
    gzip: Buffer;
  }): Promise<{ path: string; size: number; sha256: string }> {
    const session = await CodingSessionModel.find({
      owner: params.caller.owner,
      clientId: params.clientId,
      sessionId: params.sessionId,
    });
    const named = session?.files.find(({ path }) => path === params.path);
    if (!session || !named) throw new ApiError(404, NOT_NAMED);
    if (params.sha256 !== named.sha256) {
      throw new ApiError(
        422,
        "The file's hash is not the one its session named. Send the session again.",
      );
    }
    const bytes = await unpack(params.gzip);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (sha256 !== named.sha256 || bytes.length !== named.size) {
      throw new ApiError(422, "The file arrived changed. Send it again.");
    }
    await CodingSessionModel.putFile({
      codingSessionId: session.id,
      path: named.path,
      size: named.size,
      sha256,
      gzip: params.gzip,
    });
    if (named.path === `${params.sessionId}.jsonl`) {
      // The transcript is what a nocturne run reads. The upload stands
      // whether or not a run could start.
      await nocturneService
        .startRunAfterUploads(params.caller.owner)
        .catch((error) =>
          logger.warn(
            { err: error, organizationId: params.caller.owner.organizationId },
            "Nocturne run after session uploads failed to start",
          ),
        );
    }
    return { path: named.path, size: named.size, sha256 };
  }

  /**
   * Replaces the person's rule files and skills. Returns the files sent with
   * no text that the deployment does not have at that hash; then nothing
   * changes, and the program sends them again with their text.
   */
  async putSetup(params: {
    caller: Caller;
    items: AgentSetupItemInput[];
  }): Promise<string[]> {
    const held = await AgentSetupItemModel.findHashes(params.caller.owner);
    const missing = params.items
      .filter(
        (item) =>
          item.text === undefined &&
          !held.some(
            (have) => have.path === item.path && have.sha256 === item.sha256,
          ),
      )
      .map(({ path }) => path);
    if (missing.length > 0) return missing;
    for (const item of params.items) {
      if (
        item.text !== undefined &&
        createHash("sha256").update(item.text).digest("hex") !== item.sha256
      ) {
        throw new ApiError(422, `The text of ${item.path} is not its hash.`);
      }
    }
    await AgentSetupItemModel.replace({
      owner: params.caller.owner,
      items: params.items,
    });
    return [];
  }
}

export const sessionUploadService = new SessionUploadService();

export type Caller = {
  owner: { organizationId: string; userId: string };
  desktopDeviceId: string;
};

// === internal ===

const NO_KEY =
  "Send the device key, or the sign-in token, of the archestra program: Authorization: Bearer <token>.";
const UNKNOWN_KEY =
  "This device key is not valid. Sign in this computer again.";
const DEACTIVATED = "The identity provider deactivated this device's user.";
const NOT_NAMED =
  "This file is not one the session named. Send the session first.";

const gunzipAsync = promisify(gunzip);

/** The gzip's file; a body that is not a gzip, or too large unpacked, is refused. */
async function unpack(gzip: Buffer): Promise<Buffer> {
  try {
    return await gunzipAsync(gzip, { maxOutputLength: SESSION_FILE_SIZE_MAX });
  } catch {
    throw new ApiError(
      422,
      "The body is not the gzip of the file, or the file is too large.",
    );
  }
}
