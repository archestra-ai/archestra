import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import { createFastifyInstance } from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import ConnectionSetupModel from "@/models/connection-setup";
import {
  authenticateArchestraCliConnectToken,
  issueArchestraCliGrant,
  issueArchestraCliGrantForSetups,
} from "@/services/archestra-cli-grant";
import { desktopDeviceRegistrationService } from "@/services/desktop-mcp/desktop-device-registration";
import type { User } from "@/types";
import connectedDeviceRoutes from "./connected-device.routes";

/** The connected-devices routes behind a signed-in user, with the audit hook. */
export async function buildConnectedDeviceTestApp(params: {
  user: User;
  organizationId: string;
}) {
  const app = createFastifyInstance();
  app.addHook("onRequest", async (request) => {
    request.user = params.user;
    request.organizationId = params.organizationId;
  });
  registerAuditLogHook(app);
  await app.register(connectedDeviceRoutes);
  return app;
}

/**
 * Signs the `archestra` app in on one computer of a user, as an approved
 * sign-in does, with the agents it connected there. Returns the id of the
 * grant and a `connect` token of it.
 */
export async function signInTestApp(params: {
  organizationId: string;
  userId: string;
  deviceName: string | null;
  platform?: "macos" | "linux" | "windows";
  agents?: Array<"claude-code" | "codex">;
}): Promise<{ grantId: string; connectToken: string }> {
  const setups = [];
  for (const clientId of params.agents ?? ["claude-code"]) {
    const { setup } = await ConnectionSetupModel.create({
      organizationId: params.organizationId,
      userId: params.userId,
      clientId,
      platform: params.platform ?? "macos",
      baseUrl: "http://localhost:3000/v1",
      expiresAt: new Date(Date.now() + 600_000),
    });
    setups.push(setup);
  }
  const grant = await issueArchestraCliGrantForSetups(setups);
  // The program redeemed each setup on the computer.
  for (const setup of setups) {
    await db
      .update(schema.connectionSetupsTable)
      .set({ consumedAt: new Date(), deviceName: params.deviceName })
      .where(eq(schema.connectionSetupsTable.id, setup.id));
  }
  const attached = await ConnectionSetupModel.findById(setups[0].id);
  return {
    grantId: attached?.oauthGrantId ?? "",
    connectToken: grant.access_token,
  };
}

/**
 * Signs the app in on a computer with nothing to set up, and registers the
 * device of that sign-in with no key, as the program does.
 */
export async function signInWithNoApp(params: {
  organizationId: string;
  userId: string;
  deviceName: string;
}): Promise<{ grantId: string; connectToken: string; tunnelId: string }> {
  const granted = await issueArchestraCliGrant({
    userId: params.userId,
    organizationId: params.organizationId,
    deviceName: params.deviceName,
    platform: "linux",
    setups: [],
  });
  const { grantId } = await authenticateArchestraCliConnectToken(
    granted.access_token,
  );
  const { tunnelId } = await desktopDeviceRegistrationService.registerForGrant({
    userId: params.userId,
    organizationId: params.organizationId,
    grantId,
    deviceName: params.deviceName,
    platform: "linux",
    withoutKey: true,
  });
  return { grantId, connectToken: granted.access_token, tunnelId };
}
