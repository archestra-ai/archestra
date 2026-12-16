import { RouteId } from "@archestra/shared";
import {
  CONNECT_FORMAT,
  type ConnectPlan,
  ConnectPlanSchema,
  ConnectResultDetailsSchema,
  ConnectResultOutcomeSchema,
  CONNECTION_SETUP_REVISION,
} from "@archestra/shared/connect";
import {
  CONNECT_SETUP_PARTS,
  INSTALLER_CLIENT_IDS,
  INSTALLER_CLIENT_LABELS,
} from "@archestra/shared/connection-setup";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { isRateLimited } from "@/agents/utils";
import { CacheKey } from "@/cache-manager";
import type { Transaction } from "@/database";
import logger from "@/logging";
import ConnectionSetupModel from "@/models/connection-setup";
import type { SetupScriptContext } from "@/services/agent-connection-setup";
import { CLIENT_CONNECTION_INSTALLER } from "@/services/agent-connection-setup/bootstrap/client-connection-installer";
import {
  CONNECT_PLAN_BUILDERS,
  type ConnectPlanBuilder,
} from "@/services/agent-connection-setup/plans";
import {
  archestraCliAccount,
  authenticateArchestraCliConnectToken,
  revokeArchestraCliGrant,
  revokeArchestraCliGrantSetup,
} from "@/services/archestra-cli-grant";
import { connectDeploymentId } from "@/services/archestra-cli/connect-manifest";
import { clientConnectionService } from "@/services/client-connection";
import { clientConnectionRunService } from "@/services/client-connection-run";
import { mintRevokeToken, sha256Hex } from "@/services/connect-tickets";
import {
  recordConnectionSetupResult,
  recordConnectResult,
  revokeConnectionSetup,
} from "@/services/connection-setup-revocation";
import {
  ApiError,
  constructResponseSchema,
  ErrorResponsesSchema,
} from "@/types";
import {
  BatchClientConnectionStartSchema,
  BoundConnectClientSchema,
  ClientConnectionReviewSchema,
} from "@/types/client-connection";
import { ConnectRunIdSchema } from "@/types/client-connection-run";
import {
  type ConnectionSetup,
  ConnectionSetupClientIdSchema,
  ConnectionSetupPlatformSchema,
} from "@/types/connection-setup";
import { PLUGIN_DELIVERY_MAX_COUNT } from "@/types/plugin";
import {
  redeemConnectionSetup,
  refreshConnectionSetup,
  SETUP_EXPIRED_OR_USED,
} from "../connection-setup/redemption";
import { getPublicRequestOrigin } from "../request-origin";

const routes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/api/client-connections/installer",
    {
      schema: {
        operationId: RouteId.GetClientConnectionInstaller,
        tags: ["Connection Setups"],
        description:
          "Public, credential-free Node.js client connection installer.",
      },
    },
    async (_request, reply) =>
      reply
        .header("Cache-Control", "no-store")
        .type("text/javascript")
        .send(CLIENT_CONNECTION_INSTALLER),
  );

  app.post(
    "/api/client-connections",
    {
      schema: {
        operationId: RouteId.StartClientConnection,
        tags: ["Connection Setups"],
        description:
          "Starts a browser approval: for one app (the Node installer) or for several apps of one computer (`archestra connect`).",
        body: z.union([
          z.strictObject({
            clientId: ConnectionSetupClientIdSchema,
            platform: ConnectionSetupPlatformSchema,
            /** Parts the copied prompt left out; the approval cannot add them back. */
            exclude: z.array(z.enum(CONNECT_SETUP_PARTS)).max(4).optional(),
            /** Gateway slug or id picked on the Connect page; preselected on approval. */
            gateway: GatewayRefSchema.optional(),
            /** Plugin slugs picked on the Connect page; preselected on approval. */
            plugins: z
              .array(PluginSlugSchema)
              .max(PLUGIN_DELIVERY_MAX_COUNT)
              .optional(),
            /** Hostname of the machine running the installer, shown on approval. */
            deviceName: z.string().trim().min(1).max(64).optional(),
          }),
          BatchClientConnectionStartSchema,
        ]),
        response: constructResponseSchema(
          z.object({
            id: z.string(),
            deviceCode: z.string(),
            userCode: z.string(),
            verificationPath: z.string(),
            expiresAt: z.string(),
            interval: z.number(),
            /**
             * The approval starts from the choices of the Connect page run
             * that the request names: the program applies the approved
             * plan whole, with the parts it had turned off.
             */
            fromPage: z.boolean().optional(),
          }),
        ),
      },
    },
    async (request, reply) => {
      await rateLimit({ ip: request.ip, action: "start", maxRequests: 10 });
      reply.header("Cache-Control", "no-store");
      if ("clients" in request.body) {
        logger.info(
          {
            clientIds: request.body.clients.map(({ clientId }) => clientId),
            platform: request.body.platform,
            programVersion: request.body.programVersion ?? null,
            namesRun: request.body.run !== undefined,
          },
          "connect: archestra started a request",
        );
      }
      return clientConnectionService.start(request.body);
    },
  );

  app.post(
    "/api/client-connections/poll",
    {
      schema: {
        operationId: RouteId.PollClientConnection,
        tags: ["Connection Setups"],
        body: z.object({ deviceCode: DeviceCodeSchema }),
        response: constructResponseSchema(
          z.object({
            status: z.enum(["pending", "approved", "denied", "expired"]),
            /** An approved request for several apps: the apps it bound. */
            clients: z.array(BoundConnectClientSchema).optional(),
          }),
        ),
      },
    },
    async (request, reply) => {
      await rateLimit({ ip: request.ip, action: "poll", maxRequests: 120 });
      reply.header("Cache-Control", "no-store");
      return clientConnectionService.poll(request.body.deviceCode);
    },
  );

  app.post(
    "/api/client-connections/grant",
    {
      schema: {
        operationId: RouteId.RedeemClientConnectionGrant,
        tags: ["Connection Setups"],
        description:
          "Redeems one browser approval for the first-party CLI grant. Single use. With `token`, a valid connect token of the same person, the approved setups join that grant and the answer has no refresh token.",
        body: z.object({
          deviceCode: DeviceCodeSchema,
          token: RevokeTokenSchema.optional(),
        }),
        response: constructResponseSchema(
          z.object({
            access_token: z.string(),
            token_type: z.literal("Bearer"),
            expires_in: z.number(),
            expires_at: z.number(),
            refresh_token: z.string().optional(),
            scope: z.string(),
            account: CliAccountSchema,
          }),
        ),
      },
    },
    async (request, reply) => {
      await rateLimit({ ip: request.ip, action: "grant", maxRequests: 10 });
      const grant = await clientConnectionService.redeemGrant(
        request.body.deviceCode,
        request.body.token,
      );
      const account = await archestraCliAccount(
        (await authenticateArchestraCliConnectToken(grant.access_token))
          .grantId,
      );
      return reply
        .header("Cache-Control", "no-store")
        .send({ ...grant, account });
    },
  );

  app.post(
    "/api/client-connections/whoami",
    {
      schema: {
        operationId: RouteId.GetClientConnectionAccount,
        tags: ["Connection Setups"],
        description:
          "Who the CLI grant of this connect token signs in as: the person and the organization.",
        body: z.object({ token: RevokeTokenSchema }),
        response: constructResponseSchema(
          z.object({ account: CliAccountSchema }),
        ),
      },
    },
    async (request, reply) => {
      await rateLimit({ ip: request.ip, action: "whoami", maxRequests: 60 });
      const subject = await authenticateArchestraCliConnectToken(
        request.body.token,
      );
      const account = await archestraCliAccount(subject.grantId);
      return reply.header("Cache-Control", "no-store").send({ account });
    },
  );

  app.post(
    "/api/client-connections/plan",
    {
      schema: {
        operationId: RouteId.GetClientConnectionPlan,
        tags: ["Connection Setups"],
        description:
          "Redeems one app's ticket for its plan. Single use, like the setup script. With `token`, the CLI grant's connect token, the setup belongs to that grant. Without it (a program from before the grant), the plan carries a legacy setup token.",
        body: z.object({
          ticket: TicketSchema,
          token: RevokeTokenSchema.optional(),
          programVersion: ProgramVersionSchema.optional(),
          /** The app's version, as the program found it. */
          appVersion: AppVersionSchema.optional(),
        }),
        response: constructResponseSchema(
          z.object({ plan: ConnectPlanSchema }),
        ),
      },
    },
    async (request, reply) => {
      await rateLimit({ ip: request.ip, action: "plan", maxRequests: 30 });
      const { ticket, token } = request.body;
      const subject = token
        ? await authenticateArchestraCliConnectToken(token)
        : null;
      const bound = await ConnectionSetupModel.findByToken(ticket);
      // A grant's setup needs that grant's token; a setup with no grant is
      // a legacy redemption (see LEGACY below) and takes no token.
      if (
        !bound ||
        (bound.oauthGrantId ?? null) !== (subject?.grantId ?? null)
      ) {
        throw new ApiError(404, UNKNOWN_SETUP_TOKEN);
      }
      // A used or expired ticket is 410 for every app, before the builder check.
      if (bound.consumedAt || bound.expiresAt.getTime() <= Date.now()) {
        throw new ApiError(410, SETUP_EXPIRED_OR_USED);
      }
      const builder = CONNECT_PLAN_BUILDERS[bound.clientId];
      if (!builder) {
        // Before the claim, so the ticket stays unused.
        throw new ApiError(
          409,
          `archestra cannot set up ${INSTALLER_CLIENT_LABELS[bound.clientId]} from the terminal yet.`,
        );
      }
      const baseUrl = getPublicRequestOrigin(request);
      const deploymentId = await connectDeploymentId();
      const plan = await redeemConnectionSetup({
        token: ticket,
        render: async ({ setup, context, tx }): Promise<ConnectPlan> => {
          if (token) {
            return buildPlan({
              builder,
              setup,
              context,
              tx,
              baseUrl,
              deploymentId,
              token,
              appVersion: request.body.appVersion ?? null,
            });
          }
          // LEGACY: a program from before the CLI grant (archestra 0.2.x)
          // keeps a cst token per setup. Remove once no served program
          // redeems a plan without a token.
          const revoke = mintRevokeToken();
          await ConnectionSetupModel.setRevokeTokenHash({
            id: setup.id,
            revokeTokenHash: revoke.hash,
            tx,
          });
          return buildPlan({
            builder,
            setup,
            context,
            tx,
            baseUrl,
            deploymentId,
            token: revoke.token,
          });
        },
      });
      logger.info(
        {
          clientId: plan.clientId,
          setupId: plan.setupId,
          programVersion: request.body.programVersion ?? null,
        },
        "connect: archestra redeemed a plan",
      );
      // The Connect page shows the sign-in that ends this connect, if any.
      await clientConnectionRunService.recordPlan({
        setupId: plan.setupId,
        signIn: plan.ending.signIn ? { howTo: plan.ending.signIn.howTo } : null,
      });
      return reply.header("Cache-Control", "no-store").send({ plan });
    },
  );

  app.post(
    "/api/client-connections/refresh",
    {
      schema: {
        operationId: RouteId.RefreshClientConnectionPlan,
        tags: ["Connection Setups"],
        description:
          "Gives the fresh plan of a redeemed setup, so that `archestra` connects an app again with no approval: the same person, app and setup, with what the deployment offers now. With the CLI grant's connect token, `setupId` names the setup. With a legacy setup token, the plan carries a new legacy token and the one sent stops working. A revoked setup is refused.",
        body: z.object({
          token: RevokeTokenSchema,
          setupId: z.string().uuid().optional(),
          /** The Connect page's run this connect answers, if one started it. */
          run: ConnectRunIdSchema.optional(),
          programVersion: ProgramVersionSchema.optional(),
          /** The app's version, as the program found it. */
          appVersion: AppVersionSchema.optional(),
        }),
        response: constructResponseSchema(
          z.object({
            plan: ConnectPlanSchema,
            /**
             * The plan follows a Connect page run that chose the parts: the
             * program applies it whole, with the parts it had turned off.
             */
            fromPage: z.boolean(),
          }),
        ),
      },
    },
    async (request, reply) => {
      await rateLimit({ ip: request.ip, action: "refresh", maxRequests: 30 });
      const { token } = request.body;
      // LEGACY: a cst token names its setup itself. Remove with the legacy
      // plan redemption.
      const legacyHash = isLegacySetupToken(token) ? sha256Hex(token) : null;
      const subject = legacyHash
        ? null
        : await authenticateArchestraCliConnectToken(token);
      if (subject && !request.body.setupId) {
        throw new ApiError(400, "Name the setup to refresh.");
      }
      const held = subject
        ? await ConnectionSetupModel.findByIdAndGrantId({
            id: request.body.setupId ?? "",
            grantId: subject.grantId,
          })
        : await ConnectionSetupModel.findByRevokeTokenHash(legacyHash ?? "");
      if (held && legacyHash && held.oauthGrantId) {
        throw new ApiError(404, UNKNOWN_SETUP_TOKEN);
      }
      if (!held) throw new ApiError(404, UNKNOWN_SETUP_TOKEN);
      if (held.revokedAt) throw new ApiError(410, SETUP_REVOKED);
      const builder = CONNECT_PLAN_BUILDERS[held.clientId];
      if (!builder) {
        throw new ApiError(
          409,
          `archestra cannot set up ${INSTALLER_CLIENT_LABELS[held.clientId]} from the terminal yet.`,
        );
      }
      // A click on the Connect page is its own account's: a setup that
      // another account approved does not answer it.
      const run = request.body.run
        ? await clientConnectionRunService.forRefresh({
            run: request.body.run,
            setup: held,
          })
        : null;
      if (run === "anotherAccount") {
        throw new ApiError(410, SETUP_OF_ANOTHER_ACCOUNT);
      }
      // The page asked for other parts than the setup gives: the click gets
      // its own approval, which starts from the page's choices.
      if (run === "otherChoices") {
        throw new ApiError(410, SETUP_OF_OTHER_CHOICES);
      }
      const baseUrl = getPublicRequestOrigin(request);
      const deploymentId = await connectDeploymentId();
      const next = legacyHash ? mintRevokeToken() : null;
      const plan = await refreshConnectionSetup({
        setup: held,
        claim: async (tx) => {
          if (legacyHash && next) {
            const current = await ConnectionSetupModel.rotateRevokeTokenHash({
              id: held.id,
              from: legacyHash,
              to: next.hash,
              tx,
            });
            // Revoked, or another call got the plan, since the setup was read.
            if (!current) throw new ApiError(404, UNKNOWN_SETUP_TOKEN);
            return current;
          }
          const current = await ConnectionSetupModel.findByIdAndGrantId({
            id: held.id,
            grantId: subject?.grantId ?? "",
            tx,
          });
          if (!current || current.revokedAt) {
            throw new ApiError(410, SETUP_REVOKED);
          }
          return current;
        },
        render: ({ setup, context, tx }) =>
          buildPlan({
            builder,
            setup,
            context,
            tx,
            baseUrl,
            deploymentId,
            token: next?.token ?? token,
            appVersion: request.body.appVersion ?? null,
            connectedAgain: true,
          }),
      });
      logger.info(
        {
          clientId: plan.clientId,
          setupId: plan.setupId,
          programVersion: request.body.programVersion ?? null,
          namesRun: request.body.run !== undefined,
        },
        "connect: archestra got the fresh plan of a setup",
      );
      if (run) {
        await clientConnectionRunService.recordRefresh({
          runHash: run.follows,
          setupId: plan.setupId,
          signIn: plan.ending.signIn
            ? { howTo: plan.ending.signIn.howTo }
            : null,
        });
      }
      return reply
        .header("Cache-Control", "no-store")
        .send({ plan, fromPage: run?.fromPage ?? false });
    },
  );

  app.post(
    "/api/client-connections/setups",
    {
      schema: {
        operationId: RouteId.PrepareClientConnectionSetups,
        tags: ["Connection Setups"],
        description:
          "Builds the setup of each app of a signed-in `archestra` on the server, with no approval: from the Connect page's choices of the run it names, else from the app's earlier setup on that computer, else from the Connect page's defaults. Each setup belongs to the CLI grant of the connect token; the program then gets its plan from `POST /api/client-connections/refresh`.",
        body: z.object({
          token: RevokeTokenSchema,
          clients: BatchClientConnectionStartSchema.shape.clients,
          platform: ConnectionSetupPlatformSchema,
          deviceName: z.string().trim().min(1).max(64).optional(),
          /** The Connect page's run this connect answers, if one started it. */
          run: ConnectRunIdSchema.optional(),
          programVersion: ProgramVersionSchema.optional(),
        }),
        response: constructResponseSchema(
          z.object({
            setups: z.array(
              z.object({
                clientId: ConnectionSetupClientIdSchema,
                setupId: z.string().uuid(),
              }),
            ),
            refused: z.array(
              z.object({
                clientId: ConnectionSetupClientIdSchema,
                reason: z.string(),
              }),
            ),
          }),
        ),
      },
    },
    async (request, reply) => {
      await rateLimit({ ip: request.ip, action: "setups", maxRequests: 30 });
      const { body } = request;
      const subject = await authenticateArchestraCliConnectToken(body.token);
      const result = await clientConnectionService.prepareForGrant({
        grant: subject,
        clients: body.clients,
        platform: body.platform,
        deviceName: body.deviceName ?? null,
        run: body.run ?? null,
        origin: getPublicRequestOrigin(request),
      });
      return reply.header("Cache-Control", "no-store").send(result);
    },
  );

  app.post(
    "/api/client-connections/reissue",
    {
      schema: {
        operationId: RouteId.ReissueClientConnectionTicket,
        tags: ["Connection Setups"],
        description:
          "Extends one app's unredeemed ticket by ten minutes, up to an hour after its setup was prepared.",
        body: z.object({
          deviceCode: DeviceCodeSchema,
          clientId: ConnectionSetupClientIdSchema,
        }),
        response: constructResponseSchema(z.object({ expiresAt: z.string() })),
      },
    },
    async (request, reply) => {
      await rateLimit({ ip: request.ip, action: "reissue", maxRequests: 30 });
      reply.header("Cache-Control", "no-store");
      return clientConnectionService.reissue(request.body);
    },
  );

  app.post(
    "/api/client-connections/result",
    {
      schema: {
        operationId: RouteId.ReportClientConnectionResult,
        tags: ["Connection Setups"],
        description:
          "The outcome of one app's setup on the computer. A failed setup is revoked. A program that the connect manifest's `resultFields` tells so adds the parts of the setup and the gateway sign-in, again after the sign-in ends. `disconnected`: the program took the setup off the computer and kept it to connect again; nothing is revoked, and the Connect page shows the setup as not connected.",
        body: ConnectResultDetailsSchema.extend({
          token: RevokeTokenSchema,
          setupId: z.string().uuid().optional(),
          outcome: ConnectResultOutcomeSchema,
        }),
        response: { 204: z.undefined(), ...ErrorResponsesSchema },
      },
    },
    async (request, reply) => {
      await rateLimit({ ip: request.ip, action: "result", maxRequests: 30 });
      const { token, outcome, parts, signIn, setupId } = request.body;
      if (isLegacySetupToken(token)) {
        await recordConnectResult({
          revokeToken: token,
          outcome,
          details: { parts, signIn },
        });
      } else {
        const subject = await authenticateArchestraCliConnectToken(token);
        if (!setupId) throw new ApiError(400, "Name the setup to report.");
        const setup = await ConnectionSetupModel.findByIdAndGrantId({
          id: setupId,
          grantId: subject.grantId,
        });
        if (!setup) throw new ApiError(404, UNKNOWN_SETUP_TOKEN);
        await recordConnectionSetupResult({
          setup,
          outcome,
          details: { parts, signIn },
        });
      }
      // The Connect page follows the connect when a run named its approval.
      if (outcome !== "disconnected") {
        await clientConnectionRunService.recordResult({
          revokeToken: token,
          setupId,
          outcome,
          details: { parts, signIn },
        });
      }
      return reply.status(204).send();
    },
  );

  app.post(
    "/api/client-connections/revoke",
    {
      schema: {
        operationId: RouteId.RevokeClientConnectionSetup,
        tags: ["Connection Setups"],
        description:
          "Revokes a legacy setup by its cst token. With the CLI grant's connect token: `setupId` revokes that one setup and keeps the grant; without it, the whole grant and every linked setup end. Repeating revocation succeeds.",
        body: z.object({
          token: RevokeTokenSchema,
          setupId: z.string().uuid().optional(),
        }),
        response: { 204: z.undefined(), ...ErrorResponsesSchema },
      },
    },
    async (request, reply) => {
      await rateLimit({ ip: request.ip, action: "revoke", maxRequests: 30 });
      const { token, setupId } = request.body;
      if (isLegacySetupToken(token)) {
        await revokeConnectionSetup(token);
      } else {
        try {
          const subject = await authenticateArchestraCliConnectToken(token);
          if (setupId) {
            const found = await revokeArchestraCliGrantSetup({
              grantId: subject.grantId,
              setupId,
            });
            if (!found) throw new ApiError(404, UNKNOWN_SETUP_TOKEN);
          } else {
            await revokeArchestraCliGrant(subject.grantId);
          }
        } catch (error) {
          // A token that is no longer valid has nothing left to revoke: the
          // answer is the same as for a revoke that worked (RFC 7009).
          if (!(error instanceof ApiError) || error.statusCode !== 401) {
            throw error;
          }
        }
      }
      return reply.status(204).send();
    },
  );

  app.get(
    "/api/client-connections/:id",
    {
      schema: {
        operationId: RouteId.GetClientConnection,
        tags: ["Connection Setups"],
        params: IdSchema,
        response: constructResponseSchema(ClientConnectionReviewSchema),
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return clientConnectionService.get({
        id: request.params.id,
        viewer: () => ({
          userId: request.user.id,
          organizationId: request.organizationId,
        }),
      });
    },
  );

  app.post(
    "/api/client-connections/:id/decision",
    {
      schema: {
        operationId: RouteId.DecideClientConnection,
        tags: ["Connection Setups"],
        params: IdSchema,
        body: z.union([
          z.object({
            decision: z.literal("approve"),
            setupId: z.string().uuid(),
          }),
          z.object({
            decision: z.literal("approve"),
            /** A request for several apps: the setup of each app to bind. */
            setups: z
              .array(
                z.object({
                  clientId: ConnectionSetupClientIdSchema,
                  setupId: z.string().uuid(),
                }),
              )
              .min(1)
              .max(INSTALLER_CLIENT_IDS.length),
          }),
          z.object({
            decision: z.literal("approve"),
            /** A sign-in: the server builds the setup of each app. */
            signIn: z.literal(true),
          }),
          z.object({ decision: z.literal("deny") }),
        ]),
        response: constructResponseSchema(
          z.object({
            status: z.enum(["approved", "denied"]),
            clientId: ConnectionSetupClientIdSchema,
            platform: ConnectionSetupPlatformSchema,
            /** A request for several apps: the apps answered. */
            clientIds: z.array(ConnectionSetupClientIdSchema).optional(),
          }),
        ),
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const { body } = request;
      const result = await clientConnectionService.decide({
        id: request.params.id,
        setupId: "setupId" in body ? body.setupId : undefined,
        setups: "setups" in body ? body.setups : undefined,
        signIn:
          "signIn" in body
            ? {
                user: { id: request.user.id, email: request.user.email },
                pageOrigin: request.headers.origin ?? null,
              }
            : undefined,
        userId: request.user.id,
        organizationId: request.organizationId,
      });
      request.auditBefore = { status: "pending" };
      request.auditAfter =
        "clientIds" in result
          ? {
              status: result.status,
              clientIds: result.clientIds,
              platform: result.platform,
            }
          : result;
      return result;
    },
  );
};

export default routes;

// === Internal helpers
function isLegacySetupToken(token: string): boolean {
  return token.startsWith("archestra_cst_");
}

const IdSchema = z.object({ id: z.string().regex(/^[a-f0-9]{48}$/) });
const GatewayRefSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const PluginSlugSchema = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
const DeviceCodeSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const TicketSchema = z.string().min(20).max(256);
const RevokeTokenSchema = z.string().min(20).max(256);
const CliAccountSchema = z.object({
  email: z.string(),
  name: z.string(),
  organizationName: z.string().nullable(),
});
const ProgramVersionSchema = z.string().regex(/^\d+\.\d+\.\d+$/);
const AppVersionSchema = z.string().regex(/^\d+\.\d+\.\d+$/);
const UNKNOWN_SETUP_TOKEN = "Unknown setup token";
const SETUP_REVOKED = "This setup is revoked. Connect the app again.";
const SETUP_OF_ANOTHER_ACCOUNT =
  "This setup is of another account. Connect the app again.";
const SETUP_OF_OTHER_CHOICES =
  "The Connect page asked for other choices than this setup has. Approve the new setup.";

/**
 * The plan of a setup from its app's builder, with the CLI grant's connect
 * token. Keeps with the setup how to sign in by hand, which the Connect page
 * says while the sign-in is not done. `connectedAgain`: the plan connects
 * the setup again, so a setup that the program had reported as disconnected
 * is no longer that.
 */
async function buildPlan(params: {
  builder: ConnectPlanBuilder;
  setup: ConnectionSetup;
  context: SetupScriptContext;
  tx: Transaction;
  baseUrl: string;
  deploymentId: string | null;
  token: string;
  /** The app's version, as the program found it; read only for a CLI grant. */
  appVersion?: string | null;
  connectedAgain?: boolean;
}): Promise<ConnectPlan> {
  const { setup, tx } = params;
  const built = ConnectPlanSchema.safeParse(
    params.builder({
      setup,
      context: params.context,
      grant: setup.oauthGrantId
        ? { appVersion: params.appVersion ?? null }
        : null,
      plan: {
        format: CONNECT_FORMAT,
        clientId: setup.clientId,
        setupId: setup.id,
        revision: CONNECTION_SETUP_REVISION[setup.clientId],
        baseUrl: params.baseUrl,
        deploymentId: params.deploymentId,
        revokeToken: params.token,
      },
    }),
  );
  if (!built.success) {
    logger.error(
      {
        clientId: setup.clientId,
        issues: built.error.issues.map(({ code, path }) => ({ code, path })),
      },
      "connect: the plan builder returned an invalid plan",
    );
    throw new ApiError(500, "The setup plan could not be built.");
  }
  const signIn = built.data.ending.signIn;
  await ConnectionSetupModel.mergeConnectResult({
    id: setup.id,
    report: {
      ...(signIn ? { signInHowTo: signIn.howTo } : {}),
      ...(params.connectedAgain ? { disconnectedAt: null } : {}),
    },
    tx,
  });
  return built.data;
}

async function rateLimit(params: {
  ip: string;
  action: string;
  maxRequests: number;
}) {
  if (
    await isRateLimited(
      `${CacheKey.ClientConnectionRateLimit}-${params.action}-${params.ip}`,
      { windowMs: 60_000, maxRequests: params.maxRequests },
    )
  ) {
    throw new ApiError(
      429,
      "Too many connection requests. Try again in one minute.",
    );
  }
}
