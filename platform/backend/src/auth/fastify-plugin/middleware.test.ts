import { RouteId, SupportedProviders } from "@archestra/shared";
import * as Sentry from "@sentry/node";
import { eq } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { vi } from "vitest";
import config from "@/config";
import db, { schema } from "@/database";
import { enterpriseTier } from "@/enterprise-tier";
import { OrganizationModel } from "@/models";
import {
  ARCHESTRA_CLI_DOWNLOAD_PREFIX,
  OAUTH_CALLBACK_PATH,
} from "@/routes/route-paths";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { ApiError } from "@/types";
import { Authnz } from "./middleware";

// Mock Sentry
vi.mock("@sentry/node", () => ({
  setUser: vi.fn(),
}));

/** The route of a request some route matched: none of the frontend's. */
const MATCHED_ROUTE = { url: "/matched", config: {} };

describe("Authnz", () => {
  const authnz = new Authnz();

  describe("shouldSkipAuthCheck", () => {
    test("should skip auth for ACME challenge paths", async () => {
      const mockRequest = {
        url: "/.well-known/acme-challenge/test-token",
        method: "GET",
        headers: {},
        routeOptions: MATCHED_ROUTE,
      } as FastifyRequest;

      const mockReply = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      } as unknown as FastifyReply;

      // The middleware should not call reply.status() for ACME challenge paths
      await authnz.handle(mockRequest, mockReply);

      expect(mockReply.status).not.toHaveBeenCalled();
      expect(mockReply.send).not.toHaveBeenCalled();
    });

    test("should skip auth for various ACME challenge token formats", async () => {
      const acmeUrls = [
        "/.well-known/acme-challenge/",
        "/.well-known/acme-challenge/simple-token",
        "/.well-known/acme-challenge/complex-token-with-numbers-123",
        "/.well-known/acme-challenge/very_long_token_with_underscores_and_hyphens-123-456_789",
      ];

      for (const url of acmeUrls) {
        const mockRequest = {
          url,
          method: "GET",
          headers: {},
          routeOptions: MATCHED_ROUTE,
        } as FastifyRequest;

        const mockReply = {
          status: vi.fn().mockReturnThis(),
          send: vi.fn(),
        } as unknown as FastifyReply;

        await authnz.handle(mockRequest, mockReply);

        expect(mockReply.status).not.toHaveBeenCalled();
        expect(mockReply.send).not.toHaveBeenCalled();
      }
    });

    test("should skip auth for OPTIONS requests", async () => {
      const mockRequest = {
        url: "/some/protected/path",
        method: "OPTIONS",
        headers: {},
        routeOptions: MATCHED_ROUTE,
      } as FastifyRequest;

      const mockReply = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      } as unknown as FastifyReply;

      await authnz.handle(mockRequest, mockReply);

      expect(mockReply.status).not.toHaveBeenCalled();
      expect(mockReply.send).not.toHaveBeenCalled();
    });

    test("should skip auth for existing whitelisted paths", async () => {
      // Generate LLM proxy paths dynamically from SupportedProviders
      const llmProxyPaths = SupportedProviders.map(
        (provider) => `/v1/${provider}/completions`,
      );

      const whitelistedPaths = [
        "/api/auth/session",
        ...llmProxyPaths,
        "/openapi.json",
        "/health",
        "/ready",
        "/metrics",
        "/api/archestra-catalog/category",
        "/api/archestra-catalog/search?q=foo",
      ];

      for (const url of whitelistedPaths) {
        const mockRequest = {
          url,
          method: "GET",
          headers: {},
          routeOptions: MATCHED_ROUTE,
        } as FastifyRequest;

        const mockReply = {
          status: vi.fn().mockReturnThis(),
          send: vi.fn(),
        } as unknown as FastifyReply;

        await authnz.handle(mockRequest, mockReply);

        expect(mockReply.status).not.toHaveBeenCalled();
        expect(mockReply.send).not.toHaveBeenCalled();
      }
    });

    test("skips auth for GET and HEAD of the archestra program download only", async () => {
      const handle = (method: string) => {
        const request = {
          url: `${ARCHESTRA_CLI_DOWNLOAD_PREFIX}/darwin-arm64`,
          method,
          headers: {},
          routeOptions: MATCHED_ROUTE,
        } as FastifyRequest;
        const reply = {
          status: vi.fn().mockReturnThis(),
          send: vi.fn(),
        } as unknown as FastifyReply;
        return { done: authnz.handle(request, reply), reply };
      };

      for (const method of ["GET", "HEAD"]) {
        const { done, reply } = handle(method);
        await done;
        expect(reply.status).not.toHaveBeenCalled();
        expect(reply.send).not.toHaveBeenCalled();
      }
      await expect(handle("POST").done).rejects.toMatchObject({
        statusCode: 401,
      });
    });

    test("requires authentication for the MCP installation OAuth callback", async () => {
      const request = {
        url: OAUTH_CALLBACK_PATH,
        method: "POST",
        headers: {},
        routeOptions: MATCHED_ROUTE,
      } as FastifyRequest;
      const reply = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      } as unknown as FastifyReply;

      await expect(authnz.handle(request, reply)).rejects.toMatchObject({
        statusCode: 401,
      });
    });

    test("should skip auth for all supported LLM provider routes", async () => {
      // Test various path patterns for each provider
      for (const provider of SupportedProviders) {
        const providerPaths = [
          `/v1/${provider}`,
          `/v1/${provider}/`,
          `/v1/${provider}/chat/completions`,
          `/v1/${provider}/some-agent-id/chat/completions`,
        ];

        for (const url of providerPaths) {
          const mockRequest = {
            url,
            method: "POST",
            headers: {},
            routeOptions: MATCHED_ROUTE,
          } as FastifyRequest;

          const mockReply = {
            status: vi.fn().mockReturnThis(),
            send: vi.fn(),
          } as unknown as FastifyReply;

          await authnz.handle(mockRequest, mockReply);

          expect(mockReply.status).not.toHaveBeenCalled();
          expect(mockReply.send).not.toHaveBeenCalled();
        }
      }
    });

    test("should skip session auth for both unified model API paths", async () => {
      const modelRouterPaths = [
        "/v1/model-router/models",
        "/v1/model-router/chat/completions",
        "/v1/model-router/responses",
        "/v1/model-router/embeddings",
        "/v1/model-router/some-agent-id/models",
        "/v1/model-router/some-agent-id/chat/completions",
        "/v1/model-router/some-agent-id/responses",
        "/v1/model-router/some-agent-id/embeddings",
      ];

      for (const url of [
        ...modelRouterPaths,
        ...modelRouterPaths.map((path) =>
          path.replace("model-router", "unified-model"),
        ),
      ]) {
        const mockRequest = {
          url,
          method: "POST",
          headers: {},
          routeOptions: MATCHED_ROUTE,
        } as FastifyRequest;

        const mockReply = {
          status: vi.fn().mockReturnThis(),
          send: vi.fn(),
        } as unknown as FastifyReply;

        await authnz.handle(mockRequest, mockReply);

        expect(mockReply.status).not.toHaveBeenCalled();
        expect(mockReply.send).not.toHaveBeenCalled();
      }
    });

    test("should skip auth for GET requests to public SSO providers endpoint only", async () => {
      const publicSsoProviderUrl = "/api/identity-providers/public";

      const mockRequest = {
        url: publicSsoProviderUrl,
        method: "GET",
        headers: {},
        routeOptions: MATCHED_ROUTE,
      } as FastifyRequest;

      const mockReply = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      } as unknown as FastifyReply;

      await authnz.handle(mockRequest, mockReply);

      expect(mockReply.status).not.toHaveBeenCalled();
      expect(mockReply.send).not.toHaveBeenCalled();
    });

    test("lets anyone read the SPIFFE issuer's discovery document, keys and bundle, and nothing else there", async () => {
      for (const url of [
        "/api/agent-identity/spiffe/.well-known/openid-configuration",
        "/api/agent-identity/spiffe/keys",
        "/api/agent-identity/spiffe/bundle",
      ]) {
        const mockReply = {
          status: vi.fn().mockReturnThis(),
          send: vi.fn(),
        } as unknown as FastifyReply;
        await authnz.handle(
          {
            url,
            method: "GET",
            headers: {},
            routeOptions: MATCHED_ROUTE,
          } as FastifyRequest,
          mockReply,
        );
        expect(mockReply.status).not.toHaveBeenCalled();
      }

      await expect(
        authnz.handle(
          {
            url: "/api/agent-identity/spiffe/keys",
            method: "POST",
            headers: {},
            routeOptions: MATCHED_ROUTE,
          } as FastifyRequest,
          {
            status: vi.fn().mockReturnThis(),
            send: vi.fn(),
            header: vi.fn(),
          } as unknown as FastifyReply,
        ),
      ).rejects.toMatchObject({ statusCode: 401 });
    });

    test("lets anyone read the MCP OAuth Client ID Metadata Document, and only read it", async () => {
      const mockReply = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      } as unknown as FastifyReply;
      await authnz.handle(
        {
          url: "/api/mcp/oauth/client-metadata.json",
          method: "GET",
          headers: {},
          routeOptions: MATCHED_ROUTE,
        } as FastifyRequest,
        mockReply,
      );
      expect(mockReply.status).not.toHaveBeenCalled();

      await expect(
        authnz.handle(
          {
            url: "/api/mcp/oauth/client-metadata.json",
            method: "POST",
            headers: {},
            routeOptions: MATCHED_ROUTE,
          } as FastifyRequest,
          {
            status: vi.fn().mockReturnThis(),
            send: vi.fn(),
            header: vi.fn(),
          } as unknown as FastifyReply,
        ),
      ).rejects.toMatchObject({ statusCode: 401 });
    });

    test("should skip auth for GET requests to public config endpoint", async () => {
      const mockRequest = {
        url: "/api/config/public",
        method: "GET",
        headers: {},
        routeOptions: MATCHED_ROUTE,
      } as FastifyRequest;

      const mockReply = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      } as unknown as FastifyReply;

      await authnz.handle(mockRequest, mockReply);

      expect(mockReply.status).not.toHaveBeenCalled();
      expect(mockReply.send).not.toHaveBeenCalled();
    });

    test("should NOT skip auth for GET requests to full SSO providers endpoint (contains secrets)", async () => {
      const mockRequest = {
        url: "/api/identity-providers",
        method: "GET",
        headers: {},
        routeOptions: {
          schema: {
            operationId: "GetIdentityProviders",
          },
        },
      } as FastifyRequest;

      const mockReply = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      } as unknown as FastifyReply;

      // Should throw ApiError for unauthenticated requests to full providers endpoint
      await expect(authnz.handle(mockRequest, mockReply)).rejects.toThrow(
        "Unauthenticated",
      );
    });

    test("should NOT skip auth for non-GET requests to SSO providers endpoint", async () => {
      const nonGetMethods = ["POST", "PUT", "DELETE", "PATCH"];

      for (const method of nonGetMethods) {
        const mockRequest = {
          url: "/api/identity-providers",
          method,
          headers: {},
          routeOptions: {
            schema: {
              operationId: "IdentityProviderOperation",
            },
          },
        } as FastifyRequest;

        const mockReply = {
          status: vi.fn().mockReturnThis(),
          send: vi.fn(),
        } as unknown as FastifyReply;

        // Should throw ApiError for unauthenticated non-GET requests
        await expect(authnz.handle(mockRequest, mockReply)).rejects.toThrow(
          "Unauthenticated",
        );
      }
    });

    test("should skip auth for GET requests to public appearance endpoint", async () => {
      const publicAppearanceUrl = "/api/organization/appearance-settings";

      const mockRequest = {
        url: publicAppearanceUrl,
        method: "GET",
        headers: {},
        routeOptions: MATCHED_ROUTE,
      } as FastifyRequest;

      const mockReply = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      } as unknown as FastifyReply;

      await authnz.handle(mockRequest, mockReply);

      expect(mockReply.status).not.toHaveBeenCalled();
      expect(mockReply.send).not.toHaveBeenCalled();
    });

    test("should NOT skip auth for non-GET requests to public appearance endpoint", async () => {
      const nonGetMethods = ["POST", "PUT", "DELETE", "PATCH"];

      for (const method of nonGetMethods) {
        const mockRequest = {
          url: "/api/organization/appearance-settings",
          method,
          headers: {},
          routeOptions: {
            schema: {
              operationId: "AppearanceOperation",
            },
          },
        } as FastifyRequest;

        const mockReply = {
          status: vi.fn().mockReturnThis(),
          send: vi.fn(),
        } as unknown as FastifyReply;

        // Should throw ApiError for unauthenticated non-GET requests
        await expect(authnz.handle(mockRequest, mockReply)).rejects.toThrow(
          "Unauthenticated",
        );
      }
    });

    test("should NOT skip auth for GET requests to individual SSO provider endpoints", async () => {
      const individualProviderUrls = [
        "/api/identity-providers/some-id",
        "/api/identity-providers/gB4pGSDirn3hhmRJy3hCVMzRFSOhPtl3",
        "/api/identity-providers/123",
      ];

      for (const url of individualProviderUrls) {
        const mockRequest = {
          url,
          method: "GET",
          headers: {},
          routeOptions: {
            schema: {
              operationId: "GetIdentityProvider",
            },
          },
        } as FastifyRequest;

        const mockReply = {
          status: vi.fn().mockReturnThis(),
          send: vi.fn(),
        } as unknown as FastifyReply;

        await expect(authnz.handle(mockRequest, mockReply)).rejects.toThrow(
          "Unauthenticated",
        );
      }
    });

    test("should skip auth for incoming email webhook routes", async () => {
      const webhookUrls = [
        "/api/webhooks/incoming-email",
        "/api/webhooks/incoming-email?validationToken=abc123",
      ];

      for (const url of webhookUrls) {
        const mockRequest = {
          url,
          method: "POST",
          headers: {},
          routeOptions: MATCHED_ROUTE,
        } as FastifyRequest;

        const mockReply = {
          status: vi.fn().mockReturnThis(),
          send: vi.fn(),
        } as unknown as FastifyReply;

        await authnz.handle(mockRequest, mockReply);

        expect(mockReply.status).not.toHaveBeenCalled();
        expect(mockReply.send).not.toHaveBeenCalled();
      }
    });

    test("lets a sender post to a webhook trigger, and nothing else there", async () => {
      const id = "00000000-0000-4000-8000-000000000001";
      const delivery = {
        url: `/api/webhooks/triggers/${id}`,
        method: "POST",
        headers: {},
        routeOptions: MATCHED_ROUTE,
      } as FastifyRequest;
      const reply = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      } as unknown as FastifyReply;
      await authnz.handle(delivery, reply);
      expect(reply.status).not.toHaveBeenCalled();

      for (const [method, url] of [
        ["GET", `/api/webhooks/triggers/${id}`],
        ["GET", "/api/webhook-triggers"],
        ["POST", "/api/webhook-triggers"],
        ["PATCH", `/api/webhook-triggers/${id}`],
      ]) {
        await expect(
          authnz.handle(
            {
              url,
              method,
              headers: {},
              routeOptions: MATCHED_ROUTE,
            } as FastifyRequest,
            reply,
          ),
          `${method} ${url}`,
        ).rejects.toThrow("Unauthenticated");
      }
    });

    test("should NOT skip auth for incoming email setup endpoint (legacy)", async () => {
      const mockRequest = {
        url: "/api/webhooks/incoming-email/setup",
        method: "POST",
        headers: {},
        routeOptions: {
          schema: {
            operationId: "LegacyIncomingEmailSetup",
          },
        },
      } as FastifyRequest;

      const mockReply = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      } as unknown as FastifyReply;

      // Should throw ApiError for unauthenticated requests to setup endpoint
      await expect(authnz.handle(mockRequest, mockReply)).rejects.toThrow(
        "Unauthenticated",
      );
    });

    test("should skip auth for OAuth well-known discovery endpoints", async () => {
      const oauthWellKnownUrls = [
        "/.well-known/oauth-authorization-server",
        "/.well-known/oauth-protected-resource/v1/mcp/some-profile-id",
        "/.well-known/oauth-protected-resource/v1/mcp/another-id",
      ];

      for (const url of oauthWellKnownUrls) {
        const mockRequest = {
          url,
          method: "GET",
          headers: {},
          routeOptions: MATCHED_ROUTE,
        } as FastifyRequest;

        const mockReply = {
          status: vi.fn().mockReturnThis(),
          send: vi.fn(),
        } as unknown as FastifyReply;

        await authnz.handle(mockRequest, mockReply);

        expect(mockReply.status).not.toHaveBeenCalled();
        expect(mockReply.send).not.toHaveBeenCalled();
      }
    });

    test("should skip auth for OAuth consent page paths", async () => {
      const oauthConsentUrls = [
        "/oauth/consent",
        "/oauth/consent?client_id=abc&scope=mcp",
      ];

      for (const url of oauthConsentUrls) {
        const mockRequest = {
          url,
          method: "GET",
          headers: {},
          routeOptions: MATCHED_ROUTE,
        } as FastifyRequest;

        const mockReply = {
          status: vi.fn().mockReturnThis(),
          send: vi.fn(),
        } as unknown as FastifyReply;

        await authnz.handle(mockRequest, mockReply);

        expect(mockReply.status).not.toHaveBeenCalled();
        expect(mockReply.send).not.toHaveBeenCalled();
      }
    });

    test("should NOT skip auth for similar but different paths", async () => {
      const protectedPaths = [
        "/.well-known/something-else",
        "/.well-known-acme-challenge/test", // missing slash
        "/well-known/acme-challenge/test", // missing leading dot
        "/api/protected-endpoint",
      ];

      for (const url of protectedPaths) {
        const mockRequest = {
          url,
          method: "GET",
          headers: {},
          routeOptions: {
            ...MATCHED_ROUTE,
            schema: {
              operationId: "SomeProtectedRoute",
            },
          },
        } as FastifyRequest;

        const mockReply = {
          status: vi.fn().mockReturnThis(),
          send: vi.fn(),
        } as unknown as FastifyReply;

        // Should throw ApiError for unauthenticated requests to protected paths
        await expect(authnz.handle(mockRequest, mockReply)).rejects.toThrow(
          "Unauthenticated",
        );
      }
    });
  });

  describe("authMethod stamping", () => {
    /**
     * These tests verify that populateUserInfo stamps request.authMethod
     * with "session" or "api_key" after successful authentication.
     * We spy on betterAuth and UserModel to control the auth flow, and restore
     * all spies in afterEach so other tests are unaffected.
     */
    afterEach(() => {
      vi.restoreAllMocks();
    });

    test("sets authMethod=session when session auth succeeds", async () => {
      const { auth: betterAuth } = await import("@/auth/better-auth");
      const { UserModel } = await import("@/models");
      const { requiredEndpointPermissionsMap } =
        await import("@archestra/shared/access-control");

      const fakeOrgId = "org-session-test";
      const fakeUserId = "user-session-test";

      vi.spyOn(betterAuth.api, "getSession").mockResolvedValue({
        response: {
          user: { id: fakeUserId },
          session: { id: "session-abc" },
        },
        headers: new Headers(),
      } as unknown as Awaited<ReturnType<typeof betterAuth.api.getSession>>);

      vi.spyOn(UserModel, "getById").mockResolvedValue({
        id: fakeUserId,
        organizationId: fakeOrgId,
        name: "Test User",
        email: "test@example.com",
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
        image: null,
        twoFactorEnabled: null,
      } as Awaited<ReturnType<typeof UserModel.getById>>);

      // Allow any authenticated user by giving the operationId empty permissions.
      // oxlint-disable-next-line typescript/no-explicit-any -- test instrumentation
      const testOpId = "__authMethodSessionTest__" as any;
      // oxlint-disable-next-line typescript/no-explicit-any -- test instrumentation
      (requiredEndpointPermissionsMap as any)[testOpId] = {};

      const request = {
        url: "/api/some-route",
        method: "GET",
        headers: { cookie: "session=abc" },
        id: "req-session-test",
        routeOptions: { schema: { operationId: testOpId } },
      } as unknown as FastifyRequest;
      const reply = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      } as unknown as FastifyReply;

      await authnz.handle(request, reply);

      expect((request as unknown as { authMethod: string }).authMethod).toBe(
        "session",
      );

      // oxlint-disable-next-line typescript/no-explicit-any -- cleanup
      delete (requiredEndpointPermissionsMap as any)[testOpId];
    });

    test("rejects a valid session of a user the identity provider soft-deleted", async () => {
      const { auth: betterAuth } = await import("@/auth/better-auth");
      const { UserModel } = await import("@/models");
      const { requiredEndpointPermissionsMap } =
        await import("@archestra/shared/access-control");

      vi.spyOn(betterAuth.api, "getSession").mockResolvedValue({
        response: {
          user: { id: "user-soft-deleted" },
          session: { id: "session-soft-deleted" },
        },
        headers: new Headers(),
      } as unknown as Awaited<ReturnType<typeof betterAuth.api.getSession>>);

      vi.spyOn(UserModel, "getById").mockResolvedValue({
        id: "user-soft-deleted",
        organizationId: "org-soft-deleted",
        name: "Soft Deleted",
        email: "soft-deleted@example.com",
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
        image: null,
        twoFactorEnabled: null,
        softDeleted: new Date(),
      } as Awaited<ReturnType<typeof UserModel.getById>>);

      // oxlint-disable-next-line typescript/no-explicit-any -- test instrumentation
      const testOpId = "__softDeletedSessionTest__" as any;
      // oxlint-disable-next-line typescript/no-explicit-any -- test instrumentation
      (requiredEndpointPermissionsMap as any)[testOpId] = {};

      const request = {
        url: "/api/some-route",
        method: "GET",
        headers: { cookie: "session=soft-deleted" },
        id: "req-soft-deleted",
        routeOptions: { schema: { operationId: testOpId } },
      } as unknown as FastifyRequest;
      const reply = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      } as unknown as FastifyReply;

      await expect(authnz.handle(request, reply)).rejects.toMatchObject({
        statusCode: 401,
        message: "Your account was deactivated in your identity provider",
      });

      // oxlint-disable-next-line typescript/no-explicit-any -- cleanup
      delete (requiredEndpointPermissionsMap as any)[testOpId];
    });

    test("sets authMethod=api_key when API key auth succeeds", async () => {
      const { auth: betterAuth } = await import("@/auth/better-auth");
      const { UserModel } = await import("@/models");
      const { requiredEndpointPermissionsMap } =
        await import("@archestra/shared/access-control");

      const fakeOrgId = "org-apikey-test";
      const fakeUserId = "user-apikey-test";
      const fakeApiKey = "archestra_test_key";

      // Session fails → falls through to API key
      vi.spyOn(betterAuth.api, "getSession").mockRejectedValue(
        new Error("No active organization"),
      );
      vi.spyOn(betterAuth.api, "verifyApiKey").mockResolvedValue({
        valid: true,
        key: { referenceId: fakeUserId },
      } as Awaited<ReturnType<typeof betterAuth.api.verifyApiKey>>);

      vi.spyOn(UserModel, "getById").mockResolvedValue({
        id: fakeUserId,
        organizationId: fakeOrgId,
        name: "API User",
        email: "api@example.com",
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
        image: null,
        twoFactorEnabled: null,
      } as Awaited<ReturnType<typeof UserModel.getById>>);

      // oxlint-disable-next-line typescript/no-explicit-any -- test instrumentation
      const testOpId = "__authMethodApiKeyTest__" as any;
      // oxlint-disable-next-line typescript/no-explicit-any -- test instrumentation
      (requiredEndpointPermissionsMap as any)[testOpId] = {};

      const request = {
        url: "/api/some-route",
        method: "GET",
        headers: { authorization: fakeApiKey },
        id: "req-apikey-test",
        routeOptions: { schema: { operationId: testOpId } },
      } as unknown as FastifyRequest;
      const reply = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      } as unknown as FastifyReply;

      await authnz.handle(request, reply);

      expect((request as unknown as { authMethod: string }).authMethod).toBe(
        "api_key",
      );

      // oxlint-disable-next-line typescript/no-explicit-any -- cleanup
      delete (requiredEndpointPermissionsMap as any)[testOpId];
    });
  });

  describe("setSentryUserContext", () => {
    test("attributes errors to the user's id, email address and name", () => {
      authnz.setSentryUserContext({
        id: "user-123",
        email: "test@example.com",
        name: "Test User",
      } as { id: string });

      expect(Sentry.setUser).toHaveBeenCalledWith({
        id: "user-123",
        email: "test@example.com",
        username: "Test User",
      });
    });

    test("should handle errors silently", () => {
      vi.mocked(Sentry.setUser).mockImplementationOnce(() => {
        throw new Error("Sentry error");
      });

      expect(() => {
        authnz.setSentryUserContext({ id: "user-error" });
      }).not.toThrow();
    });
  });

  describe("MCP App connector auth", () => {
    const CONNECTOR_URL = "/api/mcp/app/11111111-1111-1111-1111-111111111111";
    const makeReply = () =>
      ({
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
        header: vi.fn().mockReturnThis(),
      }) as unknown as FastifyReply;

    test("stands down for a Bearer connector request (validated in-route)", async () => {
      const mockRequest = {
        url: CONNECTOR_URL,
        method: "POST",
        headers: { authorization: "Bearer connector-token" },
        routeOptions: MATCHED_ROUTE,
      } as FastifyRequest;
      const mockReply = makeReply();

      await authnz.handle(mockRequest, mockReply);

      // Skipped here so the route validates the token; no auth failure, no challenge.
      expect(mockReply.status).not.toHaveBeenCalled();
      expect(mockReply.send).not.toHaveBeenCalled();
      expect(mockReply.header).not.toHaveBeenCalled();
    });

    test("challenges a credential-less connector request (RFC 9728)", async () => {
      const mockRequest = {
        url: CONNECTOR_URL,
        method: "POST",
        headers: { host: "localhost:9000" },
        routeOptions: MATCHED_ROUTE,
      } as FastifyRequest;
      const mockReply = makeReply();

      await expect(authnz.handle(mockRequest, mockReply)).rejects.toThrow(
        "Unauthenticated",
      );
      expect(mockReply.header).toHaveBeenCalledWith(
        "WWW-Authenticate",
        expect.stringContaining("resource_metadata"),
      );
    });
  });

  describe("enforceOrganizationAuthPolicies", () => {
    beforeEach(() => {
      enterpriseTier.setUserCountForTesting(0); // licensed (small-team tier)
    });

    const enforce = (request: unknown) =>
      authnz["enforceOrganizationAuthPolicies"](request as FastifyRequest);

    const makeRequest = ({
      organizationId,
      user,
      session,
      routeId,
      authMethod = "session",
    }: {
      organizationId: string;
      user: { id: string; twoFactorEnabled: boolean | null };
      session?: { id: string; createdAt: Date };
      routeId?: RouteId;
      authMethod?: string;
    }) =>
      ({
        authMethod,
        organizationId,
        user,
        sessionInfo: session,
        routeOptions: { schema: routeId ? { operationId: routeId } : {} },
      }) as unknown as FastifyRequest;

    async function makePolicyFixtures(
      {
        makeOrganization,
        makeUser,
        makeMember,
        makeSession,
      }: {
        makeOrganization: (o?: object) => Promise<{ id: string }>;
        makeUser: (o?: object) => Promise<{
          id: string;
          twoFactorEnabled: boolean | null;
        }>;
        makeMember: (u: string, o: string, e?: object) => Promise<unknown>;
        makeSession: (
          u: string,
          o?: object,
        ) => Promise<{ id: string; createdAt: Date }>;
      },
      {
        requireTwoFactor = false,
        sessionMaxAgeSeconds = null as number | null,
        twoFactorEnabled = false,
        sessionCreatedAt = new Date(),
      } = {},
    ) {
      const organization = await makeOrganization();
      await OrganizationModel.patch(organization.id, {
        requireTwoFactor,
        sessionMaxAgeSeconds,
      });
      const user = await makeUser({ twoFactorEnabled });
      await makeMember(user.id, organization.id, { role: "member" });
      const session = await makeSession(user.id, {
        createdAt: sessionCreatedAt,
      });
      return { organization, user, session };
    }

    test("revokes a session older than the organization's cap", async ({
      makeOrganization,
      makeUser,
      makeMember,
      makeSession,
    }) => {
      const { organization, user, session } = await makePolicyFixtures(
        { makeOrganization, makeUser, makeMember, makeSession },
        {
          sessionMaxAgeSeconds: 3600,
          sessionCreatedAt: new Date(Date.now() - 7200 * 1000),
        },
      );

      const error = await enforce(
        makeRequest({ organizationId: organization.id, user, session }),
      ).then(
        () => null,
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).statusCode).toBe(401);

      const [row] = await db
        .select()
        .from(schema.sessionsTable)
        .where(eq(schema.sessionsTable.id, session.id));
      expect(row).toBeUndefined();
    });

    test("leaves a session younger than the cap alone", async ({
      makeOrganization,
      makeUser,
      makeMember,
      makeSession,
    }) => {
      const { organization, user, session } = await makePolicyFixtures(
        { makeOrganization, makeUser, makeMember, makeSession },
        {
          sessionMaxAgeSeconds: 7200,
          sessionCreatedAt: new Date(Date.now() - 60 * 1000),
        },
      );

      await enforce(
        makeRequest({ organizationId: organization.id, user, session }),
      );

      const [row] = await db
        .select()
        .from(schema.sessionsTable)
        .where(eq(schema.sessionsTable.id, session.id));
      expect(row).toBeDefined();
    });

    test("refuses non-enrolled members when the organization requires 2FA", async ({
      makeOrganization,
      makeUser,
      makeMember,
      makeSession,
    }) => {
      const { organization, user, session } = await makePolicyFixtures(
        { makeOrganization, makeUser, makeMember, makeSession },
        { requireTwoFactor: true, twoFactorEnabled: false },
      );

      const error = await enforce(
        makeRequest({
          organizationId: organization.id,
          user,
          session,
          routeId: RouteId.GetAgents,
        }),
      ).then(
        () => null,
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).statusCode).toBe(403);
      expect((error as ApiError).internalCode).toBe(
        "two_factor_setup_required",
      );
    });

    test("lets non-enrolled members reach the enrollment-surface routes", async ({
      makeOrganization,
      makeUser,
      makeMember,
      makeSession,
    }) => {
      const { organization, user, session } = await makePolicyFixtures(
        { makeOrganization, makeUser, makeMember, makeSession },
        { requireTwoFactor: true, twoFactorEnabled: false },
      );

      for (const routeId of [
        RouteId.GetConfig,
        RouteId.GetUserPermissions,
        RouteId.GetOrganization,
        RouteId.GetAppearanceSettings,
      ]) {
        await enforce(
          makeRequest({
            organizationId: organization.id,
            user,
            session,
            routeId,
          }),
        );
      }
    });

    test("lets enrolled members through untouched", async ({
      makeOrganization,
      makeUser,
      makeMember,
      makeSession,
    }) => {
      const { organization, user, session } = await makePolicyFixtures(
        { makeOrganization, makeUser, makeMember, makeSession },
        { requireTwoFactor: true, twoFactorEnabled: true },
      );

      await enforce(
        makeRequest({
          organizationId: organization.id,
          user,
          session,
          routeId: RouteId.GetAgents,
        }),
      );
    });

    test("stops enforcing entirely when the enterprise license lapses", async ({
      makeOrganization,
      makeUser,
      makeMember,
      makeSession,
    }) => {
      const { organization, user, session } = await makePolicyFixtures(
        { makeOrganization, makeUser, makeMember, makeSession },
        {
          requireTwoFactor: true,
          twoFactorEnabled: false,
          sessionMaxAgeSeconds: 3600,
          sessionCreatedAt: new Date(Date.now() - 7200 * 1000),
        },
      );

      const originalEnvFlag = config.enterpriseFeatures.core;
      Object.defineProperty(config.enterpriseFeatures, "core", {
        value: false,
        writable: true,
        configurable: true,
      });
      enterpriseTier.setUserCountForTesting(9999); // over the free threshold
      try {
        // Enrollment is refused without a license, so enforcing would
        // strand every non-enrolled member.
        await enforce(
          makeRequest({
            organizationId: organization.id,
            user,
            session,
            routeId: RouteId.GetAgents,
          }),
        );
      } finally {
        enterpriseTier.setUserCountForTesting(0);
        Object.defineProperty(config.enterpriseFeatures, "core", {
          value: originalEnvFlag,
          writable: true,
          configurable: true,
        });
      }
    });

    test("skips non-session auth methods entirely", async ({
      makeOrganization,
      makeUser,
      makeMember,
      makeSession,
    }) => {
      const { organization, user, session } = await makePolicyFixtures(
        { makeOrganization, makeUser, makeMember, makeSession },
        {
          requireTwoFactor: true,
          twoFactorEnabled: false,
          sessionMaxAgeSeconds: 3600,
          sessionCreatedAt: new Date(Date.now() - 7200 * 1000),
        },
      );

      await enforce(
        makeRequest({
          organizationId: organization.id,
          user,
          session,
          routeId: RouteId.GetAgents,
          authMethod: "apiKey",
        }),
      );

      const [row] = await db
        .select()
        .from(schema.sessionsTable)
        .where(eq(schema.sessionsTable.id, session.id));
      expect(row).toBeDefined();
    });
  });
});
