import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import config from "@/config";
import logger from "@/logging";
import AgentSetupItemModel from "@/models/agent-setup-item";
import CodingSessionModel from "@/models/coding-session";
import DesktopDeviceModel from "@/models/desktop-device";
import DreamerSetupModel from "@/models/dreamer-setup";
import {
  DESKTOP_DEVICE_KEY_PREFIX,
  desktopTunnelService,
} from "@/services/desktop-mcp/desktop-tunnel";
import { softDeletedUsers } from "@/services/soft-deleted-users";
import { taskQueueService } from "@/task-queue";
import { ApiError } from "@/types";
import type { DreamerAgentSetup } from "@/types/dreamer";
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
    if (!key?.startsWith(DESKTOP_DEVICE_KEY_PREFIX)) {
      throw new ApiError(401, NO_KEY);
    }
    const device = await DesktopDeviceModel.findByKeyHash(
      desktopTunnelService.hashDeviceKey(key),
    );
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
    if (missing.length === 0) {
      await this.whenComplete(params);
    }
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
    const held = await CodingSessionModel.heldFiles(session.id);
    const complete = session.files.every((file) =>
      held.some(
        (have) => have.path === file.path && have.sha256 === file.sha256,
      ),
    );
    if (complete) await this.whenComplete(params);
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
    if (config.dreamer.enabled) {
      await DreamerSetupModel.replace({
        ...params.caller.owner,
        setup: await dreamerSetup(params.caller.owner),
      });
    }
    return [];
  }

  // === private ===

  /** A session whose every file arrived goes to the dreamer, where it is on. */
  private async whenComplete(params: {
    caller: Caller;
    clientId: CodingSessionClientId;
    sessionId: string;
  }): Promise<void> {
    if (!config.dreamer.enabled) return;
    const session = await CodingSessionModel.find({
      owner: params.caller.owner,
      clientId: params.clientId,
      sessionId: params.sessionId,
    });
    if (!session) return;
    try {
      await taskQueueService.enqueue({
        taskType: "coding_session_mine",
        payload: { codingSessionId: session.id },
        maxAttempts: 3,
      });
    } catch (error) {
      // The upload stands; the next upload of the session queues it again.
      logger.warn(
        { err: error, codingSessionId: session.id },
        "[SessionUpload] The dreamer's review was not queued",
      );
    }
  }
}

export const sessionUploadService = new SessionUploadService();

export type Caller = {
  owner: { organizationId: string; userId: string };
  desktopDeviceId: string;
};

// === internal ===

const NO_KEY =
  "Send the device key of the archestra program: Authorization: Bearer <key>.";
const UNKNOWN_KEY =
  "This device key is not valid. Sign in this computer again.";
const DEACTIVATED = "The identity provider deactivated this device's user.";
const NOT_NAMED =
  "This file is not one the session named. Send the session first.";

/** The characters of a file that the dreamer reads, as its CLI sends them. */
const DREAMER_TEXT_CHARS = 20_000;
/** The items of each kind that the dreamer takes. */
const DREAMER_ITEMS_MAX = 500;

const gunzipAsync = promisify(gunzip);

/**
 * The person's uploaded rule files and skills in the shape the dreamer
 * reads, with the newest checkout of each of their repos.
 */
async function dreamerSetup(
  owner: Caller["owner"],
): Promise<DreamerAgentSetup> {
  const items = await AgentSetupItemModel.findForUser(owner);
  const cut = (text: string) => [...text].slice(0, DREAMER_TEXT_CHARS).join("");
  const repos = new Set<string>();
  for (const { scope } of items) {
    if (typeof scope === "object" && "repo" in scope) repos.add(scope.repo);
  }
  return {
    ruleFiles: items
      .filter(({ kind }) => kind === "rule")
      .slice(0, DREAMER_ITEMS_MAX)
      .map((item) => ({ label: item.label, text: cut(item.text) })),
    skills: items
      .filter(({ kind }) => kind === "skill")
      .slice(0, DREAMER_ITEMS_MAX)
      .map((item) => ({
        name: item.name,
        scope: item.scope,
        description: item.description,
        path: item.path,
        text: cut(item.text),
      })),
    repoRoots: await CodingSessionModel.findCheckouts({
      owner,
      projects: [...repos],
    }),
  };
}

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
