import {
  ConnectResultDetailsSchema,
  ConnectResultSignInStateSchema,
} from "@archestra/shared/connect";
import { z } from "zod";
import type { ConnectionSetupPlatform } from "./connection-setup";

/**
 * A connected agent: a Connect client id (a setup client, or an agent the
 * gateway recognises from its sign-in), or `oauth:<OAuth client id>` for an
 * agent known only from its gateway sign-in.
 */
const ConnectedClientIdSchema = z.string().min(1).max(2048);
export type ConnectedClientId = z.infer<typeof ConnectedClientIdSchema>;

/**
 * One coding client the user connected, from their redeemed setup tickets or,
 * for agents set up by hand, their gateway OAuth sign-in (one entry per
 * client). What the Connect page reads.
 */
const ConnectedClientSchema = z.object({
  clientId: ConnectedClientIdSchema,
  /** The Connect page name, or the name the agent registered with. */
  name: z.string(),
  /** Most recent connect for this client. */
  lastConnectedAt: z.date(),
  /**
   * Machines the client is connected on, most recent first; empty when
   * unknown. For a client with `disconnectedAt`: the machines it was
   * disconnected on.
   */
  deviceNames: z.array(z.string()),
  /**
   * Newest MCP gateway or LLM proxy call from this agent in the last 30 days;
   * null when none was seen, e.g. a setup that never ran or was removed, and
   * for every agent of a request with `lastSeen=omit`.
   */
  lastSeenAt: z.date().nullable(),
  /**
   * The parts of the newest setup with their states, as the `archestra`
   * program reported them; absent when it reported none.
   */
  parts: ConnectResultDetailsSchema.shape.parts,
  /**
   * The newest setup's sign-in to the MCP gateway, as the program last
   * reported it, or done when the gateway issued the agent a token since;
   * absent when nothing reported one. `howTo`: how to sign in by hand.
   */
  signIn: z
    .object({
      state: ConnectResultSignInStateSchema,
      at: z.string().optional(),
      howTo: z.string().optional(),
    })
    .optional(),
  /** When the program last reported the newest setup. */
  reportedAt: z.string().optional(),
  /**
   * For a client that the `archestra` program took off every machine it was
   * set up on, and kept to connect again: when it did so for the newest
   * setup. Such a client is not connected, and connects again without
   * approval. Absent while one of its setups is connected.
   */
  disconnectedAt: z.string().optional(),
});
export type ConnectedClient = z.infer<typeof ConnectedClientSchema>;

/** What the signed-in user connected, as the Connect page reads it. */
export const ConnectedClientsSchema = z.object({
  /**
   * The `archestra` app holds a sign-in of this user that has not expired,
   * on some computer. It ends when they log out in the app.
   */
  appSignedIn: z.boolean(),
  clients: z.array(ConnectedClientSchema),
});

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
