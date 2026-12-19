import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { isRateLimited } from "@/agents/utils";
import { CacheKey } from "@/cache-manager";
import {
  DESKTOP_DEVICE_GRANT_PATH,
  DESKTOP_DEVICE_SETUP_CODES_PATH,
  DESKTOP_DEVICES_PATH,
} from "@/routes/route-paths";
import {
  archestraCliGrantOrganizationId,
  authenticateArchestraCliConnectToken,
} from "@/services/archestra-cli-grant";
import { cliSetupCodeService } from "@/services/cli-setup-code";
import { desktopBridgeControlService } from "@/services/desktop-mcp/desktop-bridge-control";
import {
  assertServerOfDevice,
  getDesktopDeviceOfUser,
  listDesktopDevicesForUser,
  updateDesktopDeviceServer,
} from "@/services/desktop-mcp/desktop-device";
import { desktopDeviceRegistrationService } from "@/services/desktop-mcp/desktop-device-registration";
import {
  ApiError,
  ConnectionSetupPlatformSchema,
  constructResponseSchema,
  type DesktopDevice,
  DesktopDeviceServerViewSchema,
} from "@/types";

/**
 * Devices: the computers that run the tunnel client (the "MCP bridge") for
 * desktop MCP servers. A device comes from the sign-in of the `archestra`
 * program on that computer (its CLI grant): the program registers it with
 * the grant, with no approval of its own, and identifies it with short-lived
 * `device` tokens of the grant. A user sees their device here with the state
 * of its MCP servers, and controls each MCP server. A device is removed with
 * the rest of what its computer does, by the connected-devices routes. The
 * program itself is downloaded from the archestra-cli routes.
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
          "Called by the archestra program that holds a CLI grant: registers its computer's device for the grant, with no approval, for the MCP bridge and the session uploads. Replaces an earlier device of the same user. The program then identifies the device with `device` tokens of the grant (token exchange with `scope=device`).",
        tags: ["Desktop Devices"],
        body: z.object({
          /** A `connect` token of the CLI grant. */
          token: z.string().min(1).max(512),
          /** Hostname of the computer, shown in the list of devices. */
          deviceName: z.string().trim().min(1).max(64),
          platform: ConnectionSetupPlatformSchema,
        }),
        response: constructResponseSchema(z.object({ tunnelId: z.string() })),
      },
    },
    async (request, reply) => {
      await rateLimit({ ip: request.ip, action: "grant", maxRequests: 10 });
      reply.header("Cache-Control", "no-store");
      const { token, deviceName, platform } = request.body;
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
      return desktopDeviceRegistrationService.registerForGrant({
        grantId: subject.grantId,
        userId: subject.userId,
        organizationId,
        deviceName,
        platform,
      });
    },
  );

  fastify.post(
    DESKTOP_DEVICE_SETUP_CODES_PATH,
    {
      schema: {
        operationId: RouteId.CreateDesktopDeviceSetupCode,
        description:
          "A setup code of the signed-in user, for a command they copy from Archestra (the login command, the MCP bridge setup dialog's command). The program's sign-in uses it once and signs the computer in with no browser approval.",
        tags: ["Desktop Devices"],
        response: constructResponseSchema(
          z.object({ setupCode: z.string(), expiresAt: z.string() }),
        ),
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return cliSetupCodeService.create({
        userId: request.user.id,
        organizationId: request.organizationId,
      });
    },
  );
};

export default desktopDeviceRoutes;

// === Internal helpers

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
