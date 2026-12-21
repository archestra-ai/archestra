import config from "@/config";
import logger from "@/logging";
import { AgentBridge } from "./agent-bridge";

export type { AgentBridgeHostView, AgentBridgeRunEvent } from "./agent-bridge";
export { AgentBridgeError } from "./agent-bridge";
export type { AgentBridgeAgentRun } from "./protocol";
export { AgentBridgePermissionModeSchema } from "./protocol";

/** The agent bridge of this process. See `AgentBridge` for what it keeps. */
export const agentBridge = new AgentBridge({
  secret: config.auth.secret ?? null,
  log: (level, message, fields) => logger[level](fields, message),
});
