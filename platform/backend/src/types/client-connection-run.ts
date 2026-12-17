import { ConnectResultDetailsSchema } from "@archestra/shared/connect";
import { CONNECT_SETUP_PARTS } from "@archestra/shared/connection-setup";
import { z } from "zod";
import {
  ConnectionSetupClientIdSchema,
  ConnectionSetupPlatformSchema,
} from "./connection-setup";
import { PLUGIN_DELIVERY_MAX_COUNT } from "./plugin";

/**
 * Shapes of a connect run: the Connect page's click, which the `archestra`
 * program names to the server when a link or a downloaded file starts it, so
 * that the page can show the connect as it goes.
 */

/** 128 bits of randomness, in lowercase hex. Not a credential. */
export const ConnectRunIdSchema = z.string().regex(/^[a-f0-9]{32}$/);

export const StartConnectRunSchema = z.strictObject({
  clientId: ConnectionSetupClientIdSchema,
  platform: ConnectionSetupPlatformSchema,
  /** Gateway slug or id picked on the Connect page. */
  gateway: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,128}$/)
    .optional(),
  /** Plugin slugs picked on the Connect page. */
  plugins: z
    .array(z.string().regex(/^[A-Za-z0-9._-]{1,128}$/))
    .max(PLUGIN_DELIVERY_MAX_COUNT)
    .optional(),
  /** Parts the page left out. */
  exclude: z.array(z.enum(CONNECT_SETUP_PARTS)).max(4).optional(),
});

export type StartConnectRun = z.infer<typeof StartConnectRunSchema>;

/**
 * - `waiting`: nothing took the run yet.
 * - `taken`: the program took it and has not started the approval yet.
 * - `approval`: the approval waits in the browser tab the program opened.
 * - `working`: approved, or connecting again with no approval; the computer
 *   sets the app up.
 * - `done`: the program reported the setup in place.
 * - `failed`: the program reported that the setup failed.
 * - `declined`: the approval was denied, or left this app out.
 * - `expired`: a step did not come in time.
 */
export const ConnectRunStateSchema = z.enum([
  "waiting",
  "taken",
  "approval",
  "working",
  "done",
  "failed",
  "declined",
  "expired",
]);

export type ConnectRunState = z.infer<typeof ConnectRunStateSchema>;

/**
 * What the program reported about the run's app
 * (`POST /api/client-connections/result`): `parts` and `signIn` are absent
 * when the program does not report them, or the app has no sign-in.
 */
const ConnectRunResultSchema = ConnectResultDetailsSchema.extend({
  clientId: ConnectionSetupClientIdSchema,
  outcome: z.enum(["applied", "failed"]),
  reportedAt: z.string(),
});

export const ConnectRunSchema = z.object({
  state: ConnectRunStateSchema,
  clientId: ConnectionSetupClientIdSchema,
  /** The program must take the run before this time. */
  expiresAt: z.string(),
  /** While the approval waits: when it expires. */
  approval: z.object({ expiresAt: z.string() }).optional(),
  /**
   * Declined because another account approved the request the run named:
   * the app on the computer connects to that account.
   */
  approvedByAnotherAccount: z.literal(true).optional(),
  /**
   * The program connected the app again with the setup it kept on the
   * computer: the run had no approval, and opens no tab for a sign-in.
   */
  reconnect: z.literal(true).optional(),
  /** Once the program redeemed the plan of the run's app. */
  plan: z
    .object({
      /**
       * The sign-in to the MCP gateway that ends the connect, and how to do
       * it by hand; null when the setup has none.
       */
      signIn: z.object({ howTo: z.string() }).nullable(),
    })
    .optional(),
  result: ConnectRunResultSchema.optional(),
});

export type ConnectRun = z.infer<typeof ConnectRunSchema>;
