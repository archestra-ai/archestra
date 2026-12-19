import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { isRateLimited } from "@/agents/utils";
import { CacheKey } from "@/cache-manager";
import {
  DESKTOP_DEVICE_GRANT_PATH,
  DESKTOP_DEVICE_SETUP_CODES_PATH,
  DESKTOP_DEVICE_SIGN_IN_PATH,
  DESKTOP_DEVICES_PATH,
} from "@/routes/route-paths";
import {
  archestraCliGrantOrganizationId,
  authenticateArchestraCliConnectToken,
} from "@/services/archestra-cli-grant";
import { desktopBridgeControlService } from "@/services/desktop-mcp/desktop-bridge-control";
import {
  assertServerOfDevice,
  getDesktopDeviceOfUser,
  listDesktopDevicesForUser,
  updateDesktopDeviceServer,
} from "@/services/desktop-mcp/desktop-device";
import { desktopDeviceSignInService } from "@/services/desktop-mcp/desktop-device-sign-in";
import {
  LoopbackStartFields,
  LoopbackTokenBodySchema,
} from "@/services/loopback-sign-in";
import {
  ApiError,
  ConnectionSetupPlatformSchema,
  constructResponseSchema,
  type DesktopDevice,
  DesktopDeviceServerViewSchema,
} from "@/types";

/**
 * Devices: the computers that run the tunnel client (the "MCP bridge") for
 * desktop MCP servers. A user signs a device in with an approval in the
 * browser, sees it here with the state of its MCP servers, and controls each
 * MCP server. A device is removed with the rest of what its computer does,
 * by the connected-devices routes. The program itself is downloaded from the
 * archestra-cli routes.
 */
const desktopDeviceRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.get(
    DESKTOP_DEVICES_PATH,
    {
      schema: {
        operationId: RouteId.GetDesktopDevices,
        description:
          "The signed-in user's devices, with the state of each desktop MCP catalog item on them.",
        tags: ["Desktop Devices"],
        response: constructResponseSchema(z.array(DesktopDeviceViewSchema)),
      },
    },
    async (request) => listDesktopDevicesForUser({ userId: request.user.id }),
  );

  fastify.put(
    `${DESKTOP_DEVICES_PATH}/:id/servers/:catalogId`,
    {
      schema: {
        operationId: RouteId.UpdateDesktopDeviceServer,
        description:
          "Start or stop one MCP server on the signed-in user's device. A stopped MCP server stays stopped.",
        tags: ["Desktop Devices"],
        params: ServerParamsSchema,
        body: z.object({ enabled: z.boolean() }),
        response: constructResponseSchema(DesktopDeviceViewSchema),
      },
    },
    async (request) => {
      const device = await getDesktopDeviceOfUser({
        id: request.params.id,
        userId: request.user.id,
      });
      return updateDesktopDeviceServer({
        device,
        catalogId: request.params.catalogId,
        enabled: request.body.enabled,
      });
    },
  );

  fastify.post(
    `${DESKTOP_DEVICES_PATH}/:id/servers/:catalogId/restart`,
    {
      schema: {
        operationId: RouteId.RestartDesktopDeviceServer,
        description:
          "Make the tunnel client stop one MCP server on the signed-in user's device and start it again.",
        tags: ["Desktop Devices"],
        params: ServerParamsSchema,
        response: constructResponseSchema(z.object({ success: z.boolean() })),
      },
    },
    async (request) => {
      const { device, catalogId } = await serverOfCaller(request);
      await desktopBridgeControlService.restartServer({ device, catalogId });
      return { success: true };
    },
  );

  fastify.post(
    `${DESKTOP_DEVICES_PATH}/:id/servers/:catalogId/test`,
    {
      schema: {
        operationId: RouteId.TestDesktopDeviceServer,
        description:
          "Ask one MCP server on the signed-in user's device for its tool list, through the tunnel. Nothing is stored.",
        tags: ["Desktop Devices"],
        params: ServerParamsSchema,
        response: constructResponseSchema(
          z.object({ toolCount: z.number().int(), durationMs: z.number() }),
        ),
      },
    },
    async (request) => {
      const { device, catalogId } = await serverOfCaller(request);
      return desktopBridgeControlService.testServer({ device, catalogId });
    },
  );

  fastify.get(
    `${DESKTOP_DEVICES_PATH}/:id/servers/:catalogId/log`,
    {
      schema: {
        operationId: RouteId.GetDesktopDeviceServerLog,
        description:
          "The last lines one MCP server on the signed-in user's device wrote to stderr.",
        tags: ["Desktop Devices"],
        params: ServerParamsSchema,
        response: constructResponseSchema(
          z.object({ lines: z.array(z.string()) }),
        ),
      },
    },
    async (request) => {
      const { device, catalogId } = await serverOfCaller(request);
      return {
        lines: await desktopBridgeControlService.readServerLog({
          device,
          catalogId,
        }),
      };
    },
  );

  fastify.post(
    DESKTOP_DEVICE_GRANT_PATH,
    {
      schema: {
        operationId: RouteId.RegisterDesktopDeviceWithGrant,
        description:
          "Called by the archestra program that holds a CLI grant: registers its device with no approval, for the MCP bridge and the session uploads. Replaces an earlier device of the same user. With `withoutKey`, the program authenticates the device with the `connect` tokens of its grant, and gets no device key.",
        tags: ["Desktop Devices"],
        body: z.object({
          /** A `connect` token of the CLI grant. */
          token: z.string().min(1).max(512),
          /** Hostname of the computer, shown in the list of devices. */
          deviceName: z.string().trim().min(1).max(64),
          platform: ConnectionSetupPlatformSchema,
          /**
           * The program authenticates the device with the `connect` tokens
           * of its grant: no device key in the answer. A program sends it
           * only to a deployment whose connect manifest has `grantDevice`.
           */
          withoutKey: z.boolean().optional(),
        }),
        response: constructResponseSchema(
          z.object({
            /** Absent with `withoutKey`. */
            deviceKey: z.string().optional(),
            tunnelId: z.string(),
          }),
        ),
      },
    },
    async (request, reply) => {
      await rateLimit({ ip: request.ip, action: "grant", maxRequests: 10 });
      reply.header("Cache-Control", "no-store");
      const { token, deviceName, platform, withoutKey } = request.body;
      const subject = await authenticateArchestraCliConnectToken(token);
      const organizationId = await archestraCliGrantOrganizationId(
        subject.grantId,
      );
      if (!organizationId) {
        throw new ApiError(
          401,
          "Your sign-in is not valid. Run archestra login again.",
        );
      }
      return desktopDeviceSignInService.registerForGrant({
        userId: subject.userId,
        organizationId,
        grantId: subject.grantId,
        deviceName,
        platform,
        withoutKey,
      });
    },
  );

  fastify.post(
    DESKTOP_DEVICE_SIGN_IN_PATH,
    {
      schema: {
        operationId: RouteId.StartDesktopDeviceSignIn,
        description:
          "Called by the tunnel client: start a sign-in that its user approves in the browser, which then redirects to the tunnel client's loopback `redirectUri` with an authorization code (PKCE). With the setup code of a command copied from Archestra, the sign-in is approved at once and the answer has the device key.",
        tags: ["Desktop Devices"],
        body: z.object({
          /** Hostname of the computer, shown on the approval page. */
          deviceName: z.string().trim().min(1).max(64),
          platform: ConnectionSetupPlatformSchema,
          /** From the command of a setup dialog: the user's approval. */
          setupCode: SetupCodeSchema.optional(),
          ...LoopbackStartFields,
        }),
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
              /** Approved with a setup code. */
              approved: z.object({
                deviceKey: z.string(),
                tunnelId: z.string(),
              }),
            }),
          ]),
        ),
      },
    },
    async (request, reply) => {
      await rateLimit({ ip: request.ip, action: "start", maxRequests: 10 });
      reply.header("Cache-Control", "no-store");
      return desktopDeviceSignInService.start(request.body);
    },
  );

  fastify.post(
    DESKTOP_DEVICE_SETUP_CODES_PATH,
    {
      schema: {
        operationId: RouteId.CreateDesktopDeviceSetupCode,
        description:
          "A setup code of the signed-in user, for a command they copy from Archestra (the MCP bridge setup dialog, the login command). The command's start uses it once and signs the computer in with no browser approval.",
        tags: ["Desktop Devices"],
        response: constructResponseSchema(
          z.object({ setupCode: z.string(), expiresAt: z.string() }),
        ),
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return desktopDeviceSignInService.createSetupCode({
        userId: request.user.id,
        organizationId: request.organizationId,
      });
    },
  );

  fastify.get(
    `${DESKTOP_DEVICE_SETUP_CODES_PATH}/:setupCode/sign-in`,
    {
      schema: {
        operationId: RouteId.GetDesktopDeviceSetupSignIn,
        description:
          "The device that the command of this setup code signed in, for the signed-in user who got the code. Null while the code is unused.",
        tags: ["Desktop Devices"],
        params: z.object({ setupCode: SetupCodeSchema }),
        response: constructResponseSchema(
          z
            .object({
              deviceName: z.string(),
              platform: ConnectionSetupPlatformSchema,
            })
            .nullable(),
        ),
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return desktopDeviceSignInService.linkedForSetupCode({
        setupCode: request.params.setupCode,
        userId: request.user.id,
      });
    },
  );

  fastify.post(
    `${DESKTOP_DEVICE_SIGN_IN_PATH}/token`,
    {
      schema: {
        operationId: RouteId.ExchangeDesktopDeviceSignInCode,
        description:
          "Called by the tunnel client: exchange the authorization code that the browser brought to its loopback address, with its PKCE verifier and the exchange key of the start, for its device key. Single use.",
        tags: ["Desktop Devices"],
        body: LoopbackTokenBodySchema,
        response: constructResponseSchema(
          z.object({ deviceKey: z.string(), tunnelId: z.string() }),
        ),
      },
    },
    async (request, reply) => {
      await rateLimit({ ip: request.ip, action: "token", maxRequests: 30 });
      reply.header("Cache-Control", "no-store");
      return desktopDeviceSignInService.exchange(request.body);
    },
  );

  fastify.get(
    `${DESKTOP_DEVICE_SIGN_IN_PATH}/:id`,
    {
      schema: {
        operationId: RouteId.GetDesktopDeviceSignIn,
        description: "A pending device sign-in, for the approval page.",
        tags: ["Desktop Devices"],
        params: SignInIdSchema,
        response: constructResponseSchema(
          z.object({
            deviceName: z.string(),
            platform: ConnectionSetupPlatformSchema,
            expiresAt: z.string(),
          }),
        ),
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return desktopDeviceSignInService.get(request.params.id);
    },
  );

  fastify.post(
    `${DESKTOP_DEVICE_SIGN_IN_PATH}/:id/decision`,
    {
      schema: {
        operationId: RouteId.DecideDesktopDeviceSignIn,
        description:
          "Approve or deny a device sign-in. Approval registers the device for the signed-in user and replaces their earlier device. The browser then goes to `redirectTo`, which takes the answer to the tunnel client.",
        tags: ["Desktop Devices"],
        params: SignInIdSchema,
        body: z.object({ decision: z.enum(["approve", "deny"]) }),
        response: constructResponseSchema(
          z.object({
            status: z.enum(["approved", "denied"]),
            /** The tunnel client's loopback address, with the answer. */
            redirectTo: z.string(),
          }),
        ),
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const result = await desktopDeviceSignInService.decide({
        id: request.params.id,
        decision: request.body.decision,
        userId: request.user.id,
        organizationId: request.organizationId,
      });
      request.auditBefore = { status: "pending" };
      request.auditAfter = {
        status: result.status,
        deviceName: result.deviceName,
      };
      return { status: result.status, redirectTo: result.redirectTo };
    },
  );
};

export default desktopDeviceRoutes;

// === Internal helpers

const SignInIdSchema = z.object({ id: z.string().regex(/^[a-f0-9]{48}$/) });

/** 16 random bytes, base64url. */
const SetupCodeSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/);

const DesktopDeviceViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  platform: ConnectionSetupPlatformSchema,
  online: z.boolean(),
  lastPolledAt: z.date().nullable(),
  createdAt: z.date(),
  programVersion: z.string().nullable(),
  programUpdate: z.object({ version: z.string().nullable() }).nullable(),
  programAutoUpdate: z.boolean(),
  servers: z.array(DesktopDeviceServerViewSchema),
});

const ServerParamsSchema = z.object({
  id: z.string().uuid(),
  catalogId: z.string().uuid(),
});

/** The caller's own device and one MCP server on it, or a 404. */
async function serverOfCaller(request: {
  params: z.infer<typeof ServerParamsSchema>;
  user: { id: string };
}): Promise<{ device: DesktopDevice; catalogId: string }> {
  const device = await getDesktopDeviceOfUser({
    id: request.params.id,
    userId: request.user.id,
  });
  await assertServerOfDevice(device, request.params.catalogId);
  return { device, catalogId: request.params.catalogId };
}

async function rateLimit(params: {
  ip: string;
  action: string;
  maxRequests: number;
}): Promise<void> {
  if (
    await isRateLimited(
      `${CacheKey.DesktopDeviceSignInRateLimit}-${params.action}-${params.ip}`,
      { windowMs: 60_000, maxRequests: params.maxRequests },
    )
  ) {
    throw new ApiError(
      429,
      "Too many sign-in requests. Try again in one minute.",
    );
  }
}
