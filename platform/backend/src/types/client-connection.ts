import { SupportedProvidersSchema } from "@archestra/shared";
import {
  CONNECT_SETUP_PARTS,
  INSTALLER_CLIENT_IDS,
} from "@archestra/shared/connection-setup";
import { z } from "zod";
import { ConnectRunIdSchema } from "./client-connection-run";
import {
  ConnectionSetupClientIdSchema,
  ConnectionSetupPlatformSchema,
  ConnectionSetupProxyAuthSchema,
} from "./connection-setup";

/**
 * Shapes of the browser approval of `archestra connect`: one request for
 * several apps on one computer. The single-app shapes of the Node installer
 * stay in the route file.
 */

/**
 * - `new`: not connected on this computer.
 * - `update`: connected, and a newer revision exists, or a setup from before
 *   receipts.
 * - `current`: connected and current; sent so the approval page can show a
 *   setup the user revoked in Manage as disconnected.
 */
export const ConnectClientModeSchema = z.enum(["new", "update", "current"]);

export type ConnectClientMode = z.infer<typeof ConnectClientModeSchema>;

export const BatchClientConnectionStartSchema = z.strictObject({
  clients: z
    .array(
      z.strictObject({
        clientId: ConnectionSetupClientIdSchema,
        mode: ConnectClientModeSchema,
        /** The receipt's setup id. Ignored unless it is the signed-in user's own. */
        previousSetupId: z.string().uuid().optional(),
        /**
         * The parts the person wants left out: the app's row starts without
         * them. The program sends it when the person turned a part on that
         * the setup does not have, with the parts the app has on this
         * computer and that one. Sent only where the manifest's
         * `startFields` lists it.
         */
        exclude: z
          .array(z.enum(CONNECT_SETUP_PARTS))
          .max(CONNECT_SETUP_PARTS.length)
          .optional(),
      }),
    )
    .min(1)
    .max(INSTALLER_CLIENT_IDS.length)
    .refine(
      (clients) =>
        new Set(clients.map((client) => client.clientId)).size ===
        clients.length,
      "Each app can be listed once.",
    ),
  platform: ConnectionSetupPlatformSchema,
  /** Hostname of the computer, shown on approval. */
  deviceName: z.string().trim().min(1).max(64).optional(),
  /** The program's version, for logs and later checks. */
  programVersion: z
    .string()
    .regex(/^\d+\.\d+\.\d+$/)
    .optional(),
  /**
   * The connect run the program took from the Connect page's link or
   * download: the page then follows this approval and its result. Sent only
   * after the take succeeded, so a deployment of before never sees it.
   */
  run: ConnectRunIdSchema.optional(),
  /**
   * The approval signs the program in (`archestra login`): the page approves
   * the sign-in alone, and the server builds each app's setup from its
   * earlier one or the Connect page's defaults. A program of before never
   * sends it.
   */
  signIn: z.boolean().optional(),
});

export type BatchClientConnectionStart = z.infer<
  typeof BatchClientConnectionStartSchema
>;

/** The choices of an earlier setup the approval page starts a row from. */
export const PreviousConnectionSetupSchema = z.object({
  setupId: z.string().uuid(),
  /** `receipt`: the setup the computer named. `latest`: the user's latest one on this computer. */
  source: z.enum(["receipt", "latest"]),
  mcpGatewayId: z.string().uuid().nullable(),
  provider: SupportedProvidersSchema.nullable(),
  proxyAuth: ConnectionSetupProxyAuthSchema,
  model: z.string().nullable(),
  baseUrl: z.string(),
  includeSkills: z.boolean(),
  /** null: the list was left on the default; rebuild it from what is offered now. */
  skillIds: z.array(z.string().uuid()).nullable(),
  /** null: the list was left on the default; rebuild it from what is offered now. */
  pluginIds: z.array(z.string().uuid()).nullable(),
});

export type PreviousConnectionSetup = z.infer<
  typeof PreviousConnectionSetupSchema
>;

/**
 * What the Connect page's "Choose what to include" asked for, from the
 * connect run that started the request. The approval row starts from it.
 */
export const ConnectPageChoicesSchema = z.object({
  /** Parts the page left out. */
  exclude: z.array(z.enum(CONNECT_SETUP_PARTS)),
  /** Gateway slug or id picked on the page; null: the default gateway. */
  gateway: z.string().nullable(),
  /** Plugin slugs kept on the page; null: every plugin on offer. */
  plugins: z.array(z.string()).nullable(),
});

export type ConnectPageChoices = z.infer<typeof ConnectPageChoicesSchema>;

export const ConnectionRequestClientSchema = z.object({
  clientId: ConnectionSetupClientIdSchema,
  mode: ConnectClientModeSchema,
  previous: PreviousConnectionSetupSchema.nullable(),
  /**
   * The Connect page's choices, when its click started the request for this
   * app. They win over `previous`: the person just made them.
   */
  fromPage: ConnectPageChoicesSchema.nullable(),
  /**
   * The parts the program asked for, when the person turned a part on in
   * the terminal or the tray icon: the row starts from `previous` with
   * these parts left out. `fromPage` wins over it.
   */
  fromProgram: z
    .object({ exclude: z.array(z.enum(CONNECT_SETUP_PARTS)) })
    .optional(),
  /**
   * A `current` app whose setup the user revoked in Manage: the page shows it
   * as disconnected, ticked. A `current` app that is not revoked is not shown.
   */
  revokedInArchestra: z.boolean(),
});

export type ConnectionRequestClient = z.infer<
  typeof ConnectionRequestClientSchema
>;

/** What the approval page shows about a pending request. */
export const ClientConnectionReviewSchema = z.object({
  id: z.string(),
  /** The first app of a batch request. */
  clientId: ConnectionSetupClientIdSchema,
  platform: ConnectionSetupPlatformSchema,
  exclude: z.array(z.enum(CONNECT_SETUP_PARTS)),
  gateway: z.string().nullable(),
  plugins: z.array(z.string()).nullable(),
  deviceName: z.string().nullable(),
  userCode: z.string(),
  expiresAt: z.string(),
  kind: z.enum(["single", "batch"]),
  clients: z.array(ConnectionRequestClientSchema),
  /** The approval signs the program in, and shows no app. */
  signIn: z.boolean(),
});

export type ClientConnectionReview = z.infer<
  typeof ClientConnectionReviewSchema
>;

/** An app an approval bound, and when its ticket expires. */
export const BoundConnectClientSchema = z.object({
  clientId: ConnectionSetupClientIdSchema,
  expiresAt: z.string(),
});

export type BoundConnectClient = z.infer<typeof BoundConnectClientSchema>;
