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
import {
  CONNECT_PLAN_BUILDERS,
  type ConnectPlanBuilder,
} from "@/services/agent-connection-setup/plans";
import {
  ARCHESTRA_CLI_GRANT_LIFETIME_MAX_SECONDS,
  ARCHESTRA_CLI_GRANT_LIFETIME_MIN_SECONDS,
  archestraCliAccount,
  authenticateArchestraCliConnectToken,
  revokeArchestraCliGrant,
  revokeArchestraCliGrantSetup,
} from "@/services/archestra-cli-grant";
import { connectDeploymentId } from "@/services/archestra-cli/connect-manifest";
import { clientConnectionService } from "@/services/client-connection";
import { mintRevokeToken, sha256Hex } from "@/services/connect-tickets";
import { forgetLastSeen } from "@/services/connected-client";
import {
  recordConnectionSetupResult,
  recordConnectResult,
  revokeConnectionSetup,
} from "@/services/connection-setup-revocation";
import { RETIRED_SIGN_IN } from "@/services/loopback-sign-in";
import {
  LoopbackStartFields,
  LoopbackTokenBodySchema,
} from "@/services/loopback-sign-in";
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
import {
  type ConnectionSetup,
  ConnectionSetupClientIdSchema,
  ConnectionSetupPlatformSchema,
} from "@/types/connection-setup";
import { PLUGIN_DELIVERY_MAX_COUNT } from "@/types/plugin";
import {
  type ConnectionSetupEnd,
  findConnectionSetupEnd,
  redeemConnectionSetup,
  refreshConnectionSetup,
  SETUP_EXPIRED_OR_USED,
} from "../connection-setup/redemption";
import { getPublicRequestOrigin } from "../request-origin";

const routes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    "/api/client-connections",
    {
      schema: {
        operationId: RouteId.StartClientConnection,
        tags: ["Connection Setups"],
        description:
          "Starts a browser approval: for one app (the Node installer) or for several apps of one computer (`archestra connect`). The browser then takes the answer to the program's loopback `redirectUri` as an authorization code (PKCE). A sign-in with the setup code of a login command copied from the web app is approved at once, and the answer has the request's secret.",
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
            ...LoopbackStartFields,
          }),
          BatchClientConnectionStartSchema.extend(LoopbackStartFields),
        ]),
        response: constructResponseSchema(
          z.union([
            z.object({
              id: z.string(),
              /** Half of the request's secret, for the token exchange. */
              exchangeKey: z.string(),
              verificationPath: z.string(),
              expiresAt: z.string(),
            }),
            z.object({
              /** A sign-in approved with a setup code. */
              status: z.literal("approved"),
              deviceCode: z.string(),
              clients: z.array(BoundConnectClientSchema),
            }),
          ]),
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
          },
          "connect: archestra started a request",
        );
      }
      return clientConnectionService.start(
        request.body,
        getPublicRequestOrigin(request),
        {
          ip: request.ip,
          userAgent: request.headers["user-agent"] ?? null,
          requestId: request.id,
          method: request.method,
          path: request.url.split("?")[0] ?? request.url,
          route: request.routeOptions.url ?? null,
        },
      );
    },
  );

  // The poll of programs from before the loopback sign-in: they learn that
  // they need an update instead of a bare 404.
  app.post(
    "/api/client-connections/poll",
    {
      schema: {
        operationId: RouteId.RetiredClientConnectionPoll,
        hide: true,
        tags: ["Connection Setups"],
        description:
          "Retired: the program takes the approval through its loopback redirect. Answers 410.",
      },
    },
    async () => {
      throw new ApiError(410, RETIRED_SIGN_IN);
    },
  );

  app.post(
    "/api/client-connections/token",
    {
      schema: {
        operationId: RouteId.ExchangeClientConnectionCode,
        tags: ["Connection Setups"],
        description:
          "Exchanges the authorization code that the browser brought to the program's loopback address, with its PKCE verifier and the exchange key of the start, for the request's secret (`deviceCode`) and the apps the approval bound. Single use.",
        body: LoopbackTokenBodySchema,
        response: constructResponseSchema(
          z.object({
            status: z.literal("approved"),
            deviceCode: z.string(),
            /** An approved request for several apps: the apps it bound. */
            clients: z.array(BoundConnectClientSchema).optional(),
          }),
        ),
      },
    },
    async (request, reply) => {
      await rateLimit({ ip: request.ip, action: "token", maxRequests: 30 });
      reply.header("Cache-Control", "no-store");
      return clientConnectionService.exchange(request.body);
    },
  );

  app.post(
    "/api/client-connections/grant",
    {
      schema: {
        operationId: RouteId.RedeemClientConnectionGrant,
        tags: ["Connection Setups"],
        description:
          "Redeems one browser approval for the first-party CLI grant. Single use. With `token`, a valid connect token of the same person, the approved setups join that grant and the answer has no refresh token. With `lifetimeSeconds`, a new grant is a fixed one: it ends after that many seconds whatever its refreshes, and has no `offline_access` scope.",
        body: z.object({
          deviceCode: DeviceCodeSchema,
          token: RevokeTokenSchema.optional(),
          lifetimeSeconds: z
            .number()
            .int()
            .min(ARCHESTRA_CLI_GRANT_LIFETIME_MIN_SECONDS)
            .max(ARCHESTRA_CLI_GRANT_LIFETIME_MAX_SECONDS)
            .optional()
            .describe(
              "End a new grant after this many seconds, whatever its refreshes. A dev build of the program asks for one hour.",
            ),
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
        request.body.lifetimeSeconds,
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
          programVersion: ProgramVersionSchema.optional(),
          /** The app's version, as the program found it. */
          appVersion: AppVersionSchema.optional(),
        }),
        response: constructResponseSchema(
          z.object({
            plan: ConnectPlanSchema,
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
        },
        "connect: archestra got the fresh plan of a setup",
      );
      return reply.header("Cache-Control", "no-store").send({ plan });
    },
  );

  app.post(
    "/api/client-connections/setups",
    {
      schema: {
        operationId: RouteId.PrepareClientConnectionSetups,
        tags: ["Connection Setups"],
        description:
          "Builds the setup of each app of a signed-in `archestra` on the server, with no approval: from the app's earlier setup on that computer, else from the Connect page's defaults. Each setup belongs to the CLI grant of the connect token; the program then gets its plan from `POST /api/client-connections/refresh`.",
        body: z.object({
          token: RevokeTokenSchema,
          clients: BatchClientConnectionStartSchema.shape.clients,
          platform: ConnectionSetupPlatformSchema,
          deviceName: z.string().trim().min(1).max(64).optional(),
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
        origin: getPublicRequestOrigin(request),
      });
      return reply.header("Cache-Control", "no-store").send(result);
    },
  );

  app.post(
    "/api/client-connections/setups/check",
    {
      schema: {
        operationId: RouteId.CheckClientConnectionSetups,
        tags: ["Connection Setups"],
        description:
          "Says which setups of the connect token's CLI grant still work, for the status that `archestra` shows of each app. Read-only. A setup ended when its app is refused now: it was revoked, its person was deactivated, left the organization or lost the MCP gateway, or its LLM proxy key is gone. A setup that is missing from the answer is not known: it is not of this grant, or could not be checked now.",
        body: z.object({
          token: RevokeTokenSchema,
          /** The setups of the program's receipts: one per app at most. */
          setups: z
            .array(
              z.object({
                setupId: z.string().uuid(),
                /** The parts the app does not use on this computer: these do not end it. */
                exclude: z.array(z.enum(CONNECT_SETUP_PARTS)).max(4).optional(),
              }),
            )
            .min(1)
            .max(INSTALLER_CLIENT_IDS.length),
        }),
        response: constructResponseSchema(
          z.object({
            setups: z.array(
              z.object({
                setupId: z.string().uuid(),
                /** Why the setup ended. Null: it works. */
                ended: z
                  .object({
                    /** One plain sentence, for the person. */
                    reason: z.string(),
                    /** Who can help: a new connect, or an admin. */
                    remedy: z.enum(["connect", "admin"]),
                  })
                  .nullable(),
              }),
            ),
          }),
        ),
      },
    },
    async (request, reply) => {
      await rateLimit({
        ip: request.ip,
        action: "setups-check",
        maxRequests: 120,
      });
      const { token, setups: asked } = request.body;
      const subject = await authenticateArchestraCliConnectToken(token);
      const excluded = new Map(
        asked.map(({ setupId, exclude }) => [setupId, exclude ?? []]),
      );
      const held = await ConnectionSetupModel.findByGrantId(subject.grantId);
      const setups: Array<{
        setupId: string;
        ended: ConnectionSetupEnd | null;
      }> = [];
      for (const setup of held) {
        const exclude = excluded.get(setup.id);
        if (!exclude) continue;
        try {
          setups.push({
            setupId: setup.id,
            ended: await findConnectionSetupEnd(setup, exclude),
          });
        } catch (error) {
          // Not known now: the program keeps what it showed.
          logger.warn(
            { err: error, clientId: setup.clientId, setupId: setup.id },
            "connect: a setup could not be checked",
          );
        }
      }
      return reply.header("Cache-Control", "no-store").send({ setups });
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
        await forgetLastSeen({
          organizationId: setup.organizationId,
          userId: setup.userId,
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
          ip: request.ip,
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
            /** The first app; null for a sign-in that names none. */
            clientId: ConnectionSetupClientIdSchema.nullable(),
            platform: ConnectionSetupPlatformSchema,
            /** A request for several apps: the apps answered. */
            clientIds: z.array(ConnectionSetupClientIdSchema).optional(),
            /** The program's loopback address, with the answer. */
            redirectTo: z.string(),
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
      // `redirectTo` carries the authorization code: never audited.
      request.auditAfter =
        "clientIds" in result
          ? {
              status: result.status,
              clientIds: result.clientIds,
              platform: result.platform,
            }
          : {
              status: result.status,
              clientId: result.clientId,
              platform: result.platform,
            };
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
