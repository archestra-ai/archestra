import { z } from "zod";
import type { ConnectionSetupPlatform } from "./connection-setup";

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
