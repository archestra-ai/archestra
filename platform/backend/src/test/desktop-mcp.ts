import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ARCHESTRA_CLI_OAUTH_CLIENT_ID,
  DESKTOP_DEVICE_OAUTH_SCOPE,
  OAUTH_TOKEN_TYPE,
} from "@archestra/shared";
import { afterEach, beforeEach, expect, vi } from "vitest";
import config from "@/config";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import DesktopDeviceModel from "@/models/desktop-device";
import {
  authenticateArchestraCliConnectToken,
  exchangeArchestraCliToken,
  issueArchestraCliGrant,
} from "@/services/archestra-cli-grant";
import { desktopDeviceRegistrationService } from "@/services/desktop-mcp/desktop-device-registration";
import type {
  ConnectionSetupPlatform,
  DesktopDevice,
  DesktopMcpJsonRpcMessage,
} from "@/types";

export interface TestDevice {
  device: DesktopDevice;
  /** A short-lived `device` token of the computer's CLI grant. */
  deviceToken: string;
  /** A `connect` token of the computer's CLI grant. */
  connectToken: string;
  grantId: string;
  tunnelId: string;
  /**
   * The headers the tunnel client of this device sends: the bearer header,
   * and the version of its program when the device has one.
   */
  headers: { authorization: string; "x-tunnel-client-version"?: string };
}

/**
 * Signs in the `archestra` program of a computer for a user, as an approved
 * sign-in with nothing to set up does, registers its device with the grant
 * and gets a `device` token of it, as the program does. With
 * `programVersion`, the device has reported that version of its program
 * already, and sends it with each request, as a tunnel client does: a poll
 * with no version stores that the device reported none.
 */
export async function connectTestDevice(params: {
  organizationId: string;
  userId: string;
  name?: string;
  platform?: ConnectionSetupPlatform;
  programVersion?: string;
  /** A `connect` token of a grant the computer has already: no new one. */
  connectToken?: string;
}): Promise<TestDevice> {
  const signedIn = await signInTestComputer(params);
  const { programVersion } = params;
  if (programVersion) {
    await DesktopDeviceModel.recordPoll(signedIn.device.id, {
      clientVersion: programVersion,
      clientTarget: null,
      clientSha256: null,
    });
  }
  const device =
    (await DesktopDeviceModel.findById(signedIn.device.id)) ?? signedIn.device;
  return {
    ...signedIn,
    device,
    headers: {
      authorization: `Bearer ${signedIn.deviceToken}`,
      ...(programVersion ? { "x-tunnel-client-version": programVersion } : {}),
    },
  };
}

/**
 * The CLI grant of a computer with no app setup, its registered device, and
 * a `device` token of the grant.
 */
export async function signInTestComputer(params: {
  organizationId: string;
  userId: string;
  name?: string;
  platform?: ConnectionSetupPlatform;
  /** A `connect` token of a grant the computer has already: no new one. */
  connectToken?: string;
}): Promise<Omit<TestDevice, "headers">> {
  const name = params.name ?? "MBP-0142";
  const platform = params.platform ?? "macos";
  const connectToken =
    params.connectToken ??
    (
      await issueArchestraCliGrant({
        userId: params.userId,
        organizationId: params.organizationId,
        deviceName: name,
        platform,
        setups: [],
      })
    ).access_token;
  const { tunnelId } = await desktopDeviceRegistrationService.registerForGrant({
    grantId: await grantIdOf(connectToken),
    userId: params.userId,
    organizationId: params.organizationId,
    deviceName: name,
    platform,
  });
  const deviceToken = await deviceTokenOf(connectToken);
  const device = await DesktopDeviceModel.findByUserId(params.userId);
  if (!device) throw new Error("the device was not registered");
  return {
    device,
    deviceToken,
    connectToken,
    grantId: device.oauthGrantId ?? "",
    tunnelId,
  };
}

/** A `device` token of the grant of a `connect` token, by token exchange. */
export async function deviceTokenOf(connectToken: string): Promise<string> {
  const exchanged = await exchangeArchestraCliToken({
    clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
    subjectToken: connectToken,
    subjectTokenType: OAUTH_TOKEN_TYPE.AccessToken,
    scope: DESKTOP_DEVICE_OAUTH_SCOPE,
    tokenEndpointOrigin: "http://localhost:3000",
  });
  if (!exchanged.ok) {
    throw new Error(`no device token: ${exchanged.body.error_description}`);
  }
  return exchanged.body.access_token;
}

async function grantIdOf(connectToken: string): Promise<string> {
  return (await authenticateArchestraCliConnectToken(connectToken)).grantId;
}

/**
 * Gives every test of the file its own download folder for the `archestra`
 * programs, empty at first. `writeProgram` puts the file of one target in it
 * and returns the SHA-256 of that file; `writeManifest` writes
 * `manifest.json` as given.
 */
export function useServedProgramDir(): {
  writeProgram: (params: { file: string; content: string }) => Promise<string>;
  writeManifest: (content: string) => Promise<void>;
} {
  let downloadDir: string;
  beforeEach(async () => {
    downloadDir = await mkdtemp(path.join(tmpdir(), "archestra-cli-"));
    config.archestraCli.downloadDir = downloadDir;
  });
  afterEach(async () => {
    await rm(downloadDir, { recursive: true, force: true });
  });
  return {
    writeProgram: async ({ file, content }) => {
      await writeFile(path.join(downloadDir, file), content);
      return sha256Of(content);
    },
    writeManifest: (content) =>
      writeFile(path.join(downloadDir, "manifest.json"), content),
  };
}

/** The SHA-256 of a text in lower-case hex, as the tunnel client reports it. */
export function sha256Of(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Waits for the first poll of a device: from then on it is online. */
export async function waitUntilOnline(deviceId: string): Promise<void> {
  await vi.waitFor(async () => {
    const device = await DesktopDeviceModel.findById(deviceId);
    expect(device?.lastPolledAt).not.toBeNull();
  });
}

/** The `X-Tunnel-MCP-Server-Info` header value for a set of ready channels. */
export function serverInfoHeader(channels: string[]): string {
  return JSON.stringify({
    version: 1,
    channels: channels.map((name) => ({ name, proc_affinity: true })),
  });
}

type McpAnswer = (message: {
  channel: string;
  method: string;
  params?: unknown;
}) => unknown | Promise<unknown>;

/**
 * A stand-in for the tunnel client on a device: it polls the tunnel routes of
 * the given app and answers every request with the given function, over the
 * same HTTP calls the real client makes. An error the function throws becomes
 * a JSON-RPC error. Call `stop()` when done.
 */
export function runTestTunnelClient(params: {
  app: FastifyInstanceWithZod;
  device: TestDevice;
  readyChannels: string[];
  answer: McpAnswer;
}): { stop: () => Promise<void> } {
  const { app, device } = params;
  let stopped = false;

  const loop = (async () => {
    while (!stopped) {
      const poll = await app.inject({
        method: "GET",
        url: `/v1/tunnels/${device.tunnelId}/poll?timeout_ms=200`,
        headers: {
          ...device.headers,
          "x-tunnel-mcp-server-info": serverInfoHeader(params.readyChannels),
        },
      });
      if (poll.statusCode !== 200) continue;
      const { commands } = poll.json<{
        commands: Array<{
          request_id: string;
          channel: string;
          jsonrpc: DesktopMcpJsonRpcMessage;
        }>;
      }>();
      for (const command of commands) {
        const {
          id,
          method,
          params: rpcParams,
        } = command.jsonrpc as {
          id?: string | number;
          method: string;
          params?: unknown;
        };
        const isNotification = id === undefined;
        const payload = isNotification
          ? { resp_type: "notify_ack", resp_code: 202 }
          : {
              resp_type: "jsonrpc_response",
              resp_code: 200,
              resp_json: {
                jsonrpc: "2.0",
                id,
                ...(await answerOf(params.answer, {
                  channel: command.channel,
                  method,
                  params: rpcParams,
                })),
              },
            };
        await app.inject({
          method: "POST",
          url: `/v1/tunnels/${device.tunnelId}/response`,
          headers: device.headers,
          payload: {
            request_id: command.request_id,
            channel: command.channel,
            ...payload,
          },
        });
      }
    }
  })();

  return {
    stop: async () => {
      stopped = true;
      await loop;
    },
  };
}

/** The `result` of an answer, or the JSON-RPC `error` for what it threw. */
async function answerOf(
  answer: McpAnswer,
  message: Parameters<McpAnswer>[0],
): Promise<{ result: unknown } | { error: { code: number; message: string } }> {
  try {
    return { result: await answer(message) };
  } catch (error) {
    return {
      error: {
        code: -32000,
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}
