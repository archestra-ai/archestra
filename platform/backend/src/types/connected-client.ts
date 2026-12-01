import { z } from "zod";
import {
  type ConnectionSetupPlatform,
  ConnectionSetupPlatformSchema,
} from "./connection-setup";

/**
 * A connected agent: a Connect client id (a setup client, or an agent the
 * gateway recognises from its sign-in), or `oauth:<OAuth client id>` for an
 * agent known only from its gateway sign-in.
 */
export const ConnectedClientIdSchema = z.string().min(1).max(2048);
export type ConnectedClientId = z.infer<typeof ConnectedClientIdSchema>;

/**
 * One coding client the user connected, from their redeemed setup tickets or,
 * for agents set up by hand, their gateway OAuth sign-in (one entry per
 * client). What the Connect page reads.
 */
export const ConnectedClientSchema = z.object({
  clientId: ConnectedClientIdSchema,
  /** The Connect page name, or the name the agent registered with. */
  name: z.string(),
  /** Most recent connect for this client. */
  lastConnectedAt: z.date(),
  /** Machines the client was connected on, most recent first; empty when unknown. */
  deviceNames: z.array(z.string()),
  /**
   * Newest MCP gateway or LLM proxy call from this agent in the last 30 days;
   * null when none was seen, e.g. a setup that never ran or was removed.
   */
  lastSeenAt: z.date().nullable(),
});
export type ConnectedClient = z.infer<typeof ConnectedClientSchema>;

/** A connected client with the setup details the audit log keeps. */
export interface ConnectedClientRecord extends ConnectedClient {
  /** Null when the agent is known only from its OAuth sign-in. */
  platform: ConnectionSetupPlatform | null;
  mcpGatewayId: string | null;
  llmProxyId: string | null;
  /** First connect for this client. */
  connectedAt: Date;
}

export const ConnectionEventActionSchema = z.enum([
  "connected",
  "disconnected",
]);
export type ConnectionEventAction = z.infer<typeof ConnectionEventActionSchema>;

/**
 * One entry of the organization's agent connection log: a member connected an
 * agent through the Connect page, or that agent was disconnected.
 */
export const ConnectionEventSchema = z.object({
  id: z.string(),
  action: ConnectionEventActionSchema,
  occurredAt: z.date(),
  userId: z.string(),
  userName: z.string(),
  userEmail: z.string(),
  /**
   * Connect page client id when the agent is recognised; null for an agent
   * set up by hand that signed in under a name of its own.
   */
  clientId: z.string().nullable(),
  /** The Connect page label, or the name the agent registered with. */
  agentName: z.string(),
  /**
   * How the event was recorded: a Connect page setup (or its disconnect), or
   * an agent's first OAuth sign-in to the gateway.
   */
  via: z.enum(["setup", "oauthSignIn"]),
  /** Connect events only. */
  platform: z.union([ConnectionSetupPlatformSchema, z.null()]),
  /** Hostname the installer reported; null for disconnects and old installers. */
  deviceName: z.string().nullable(),
  /** Gateway the agent got tools from; null when tools were left out. */
  mcpGateway: z.object({ id: z.string(), name: z.string() }).nullable(),
  /** LLM proxy the agent's model calls were routed through; null when not. */
  llmProxy: z.object({ id: z.string(), name: z.string() }).nullable(),
  includeSkills: z.boolean(),
  /** How many skills the setup synced; deleted skills drop out. */
  skillCount: z.number(),
  /** Set when someone other than the user disconnected the agent. */
  disconnectedBy: z.object({ id: z.string(), name: z.string() }).nullable(),
});
export type ConnectionEvent = z.infer<typeof ConnectionEventSchema>;

/**
 * One agent's calls through one MCP gateway or LLM proxy, over the lookback
 * window: what a member's agents actually did.
 */
export const AdoptionUseSchema = z.object({
  /** The gateway or LLM proxy called; id null for the default LLM proxy. */
  via: z.object({ id: z.string().nullable(), name: z.string() }),
  /** The agent that made the calls, named best effort. */
  agent: z.object({ clientId: z.string().nullable(), name: z.string() }),
  calls: z.number(),
  lastSeenAt: z.date(),
});
export type AdoptionUse = z.infer<typeof AdoptionUseSchema>;
