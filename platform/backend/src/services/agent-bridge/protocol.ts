import { z } from "zod";

/**
 * Wire protocol of the agent bridge (proof of concept).
 *
 * A host is a computer that runs coding harnesses (Claude Code, Codex) for
 * its owner. It dials out to the platform, so the platform can sit in a
 * container that cannot reach the computer.
 *
 * Two WebSocket channels, both opened by the host, both JSON text frames:
 *
 * - The host channel carries control only: the host says what it can run,
 *   the platform asks it to launch or stop a run.
 * - A run channel, one per run, carries that run's output to the platform
 *   and follow-up messages to the harness.
 */
export const AGENT_BRIDGE_PROTOCOL_VERSION = 1;

export const AGENT_BRIDGE_HOST_CHANNEL_PATH = "/api/agent-bridge/host";
export const AGENT_BRIDGE_RUN_CHANNEL_PATH = "/api/agent-bridge/run";

/** Every host token starts with this prefix. */
export const AGENT_BRIDGE_HOST_TOKEN_PREFIX = "archestra_abh_";

/** What the harness may do without asking; the host maps it to its client. */
export const AgentBridgePermissionModeSchema = z.enum([
  "default",
  "acceptEdits",
  "plan",
  "bypassPermissions",
]);
export type AgentBridgePermissionMode = z.infer<
  typeof AgentBridgePermissionModeSchema
>;

const HarnessSchema = z.object({
  name: z.string().min(1).max(64),
  available: z.boolean(),
});

export const HostHelloFrameSchema = z.object({
  type: z.literal("host.hello"),
  protocol: z.number().int(),
  name: z.string().min(1).max(128),
  version: z.string().max(64),
  platform: z.string().max(64),
  harnesses: z.array(HarnessSchema).max(32),
  /** Folders the host owner allows runs to work in. */
  workspaces: z.array(z.string().max(4096)).max(64),
  /** Runs whose harness process is alive on the host right now. */
  runs: z.array(z.string().max(64)).max(256),
});

const RunLaunchResultFrameSchema = z.object({
  type: z.literal("run.launch.result"),
  requestId: z.string(),
  ok: z.boolean(),
  error: z.string().max(2000).optional(),
});

const RunStopResultFrameSchema = z.object({
  type: z.literal("run.stop.result"),
  requestId: z.string(),
  ok: z.boolean(),
  error: z.string().max(2000).optional(),
});

const RunExitedFrameSchema = z.object({
  type: z.literal("run.exited"),
  runId: z.string(),
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  error: z.string().max(2000).optional(),
});

/** Frames a host sends on the host channel after its hello. */
export const HostFrameSchema = z.discriminatedUnion("type", [
  RunLaunchResultFrameSchema,
  RunStopResultFrameSchema,
  RunExitedFrameSchema,
]);

/** Frames a host sends on a run channel. `seq` counts from 1 per run. */
export const RunFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("run.output"),
    seq: z.number().int().positive(),
    stream: z.enum(["stdout", "stderr"]),
    data: z.string(),
  }),
  z.object({
    type: z.literal("run.turn"),
    seq: z.number().int().positive(),
    /** `idle`: the harness finished a turn and waits for the next message. */
    state: z.enum(["working", "idle"]),
    result: z.string().optional(),
    isError: z.boolean().optional(),
    sessionId: z.string().max(256).optional(),
  }),
]);

/** Frames the platform sends on the host channel. */
export type PlatformHostFrame =
  | { type: "host.welcome"; hostId: string }
  | {
      type: "run.launch";
      requestId: string;
      runId: string;
      runToken: string;
      harness: string;
      workspace: string;
      prompt: string;
      permissionMode: AgentBridgePermissionMode;
      model?: string;
    }
  | { type: "run.stop"; requestId: string; runId: string };

/** Frames the platform sends on a run channel. */
export type PlatformRunFrame =
  /** `resumeFrom`: the next `seq` the platform has not seen yet. */
  | { type: "run.attached"; resumeFrom: number }
  | { type: "run.input"; text: string };
