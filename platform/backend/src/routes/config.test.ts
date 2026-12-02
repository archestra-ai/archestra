import config from "@/config";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { agentSandboxApi } from "@/k8s/agent-runtime/sandbox-api";
import { OrganizationModel } from "@/models";
import GuardrailsDeploymentModel from "@/models/guardrails-deployment";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from "@/test";
import type { User } from "@/types";

describe("config routes", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    await makeMember(user.id, organizationId, { role: "admin" });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      (request as typeof request & { user: User }).user = user;
      (
        request as typeof request & {
          organizationId: string;
        }
      ).organizationId = organizationId;
    });

    const { default: configRoutes } = await import("./config");
    await app.register(configRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  test.for([1, 2])(
    "returns public config without authentication for isolated database %s",
    async () => {
      const expectedAnalyticsState =
        await OrganizationModel.getAnalyticsState();
      const getAnalyticsStateSpy = vi.spyOn(
        OrganizationModel,
        "getAnalyticsState",
      );
      onTestFinished(() => getAnalyticsStateSpy.mockRestore());

      const response = await app.inject({
        method: "GET",
        url: "/api/config/public",
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().analytics.instanceId).toBe(
        expectedAnalyticsState.analyticsInstanceId,
      );
      expect(response.json()).toEqual({
        disableBasicAuth: expect.any(Boolean),
        disableInvitations: expect.any(Boolean),
        disableImpersonation: expect.any(Boolean),
        devAutoLoginEnabled: expect.any(Boolean),
        maintenanceMode: null,
        siteNotificationMessage: null,
        enterpriseCoreActive: expect.any(Boolean),
        analytics: {
          enabled: expect.any(Boolean),
          instanceId: expect.any(String),
          posthog: {
            key: expect.any(String),
            host: expect.any(String),
          },
        },
        // The test env sets no ARCHESTRA_RUM_EXPORTER_OTLP_ENDPOINT, so the
        // opt-in RUM pipeline must report itself concretely off here — an
        // always-true regression would silently turn client telemetry on.
        rum: {
          enabled: false,
          sampleRate: 1,
        },
      });

      const cachedResponse = await app.inject({
        method: "GET",
        url: "/api/config/public",
      });

      expect(cachedResponse.statusCode).toBe(200);
      expect(cachedResponse.json().analytics.instanceId).toBe(
        response.json().analytics.instanceId,
      );
      expect(getAnalyticsStateSpy).toHaveBeenCalledTimes(1);
    },
  );

  test("reports Agent Runtime and OpenAPPA availability", async () => {
    const sandboxInstalled = vi
      .spyOn(agentSandboxApi, "isInstalled", "get")
      .mockReturnValue(false);
    try {
      const missing = (
        await app.inject({ method: "GET", url: "/api/config" })
      ).json();
      // The backend settings stay visible so the UI can explain what is
      // missing instead of hiding Agent Runtime entirely.
      expect(missing.features.agentRuntime).toBe(false);
      expect(missing.features.agentRuntimeBackend).toMatchObject({
        name: "kubernetes",
        available: false,
        defaultTtlHours: config.agentRuntime.defaultTtlHours,
      });
      // Tiers and their default are organization settings, not public config.
      expect(missing.features.agentRuntimeBackend).not.toHaveProperty("tiers");
      expect(missing.features.agentRuntimeBackend).not.toHaveProperty(
        "defaultTier",
      );

      sandboxInstalled.mockReturnValue(true);
      const installed = (
        await app.inject({ method: "GET", url: "/api/config" })
      ).json();
      expect(installed.features.openappaEnabled).toBe(true);
      expect(await GuardrailsDeploymentModel.isEnabled()).toBe(false);
      expect(installed.features.agentRuntime).toBe(true);
      expect(installed.features.agentRuntimeBackend).toMatchObject({
        name: "kubernetes",
        available: true,
      });
    } finally {
      sandboxInstalled.mockRestore();
    }
  });
});
