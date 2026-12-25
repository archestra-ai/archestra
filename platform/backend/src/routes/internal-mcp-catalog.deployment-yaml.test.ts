import Fastify, { type FastifyInstance } from "fastify";
import {
  hasZodFastifySchemaValidationErrors,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { vi } from "vitest";
import { auth as betterAuth } from "@/auth/better-auth";
import mcpServerRuntimeManager from "@/k8s/mcp-server-runtime/manager";
import { InternalMcpCatalogModel } from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { ApiError, type User } from "@/types";
import internalMcpCatalogRoutes from "./internal-mcp-catalog";

const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";

const VALID_DEPLOYMENT_YAML = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: example
spec:
  template:
    spec:
      containers:
        - name: mcp
          image: registry.example.com/mcp:latest
`;

describe("internal MCP catalog deployment YAML routes", () => {
  let app: FastifyInstance;
  let organizationId: string;
  let user: User;

  beforeEach(async ({ makeMember, makeOrganization, makeUser }) => {
    vi.clearAllMocks();
    vi.spyOn(betterAuth.api, "getSession").mockImplementation(
      async () => ({ user: { id: user.id } }) as never,
    );

    const organization = await makeOrganization();
    organizationId = organization.id;
    user = await makeUser();
    await makeMember(user.id, organization.id, { role: "admin" });

    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.setErrorHandler((error, _request, reply) => {
      if (error instanceof ApiError) {
        return reply.status(error.statusCode).send({
          error: { message: error.message, type: error.type },
        });
      }
      if (hasZodFastifySchemaValidationErrors(error)) {
        return reply.status(400).send({
          error: { message: error.message, type: "api_validation_error" },
        });
      }
      const err = error as Error & { statusCode?: number };
      const status = err.statusCode ?? 500;
      return reply.status(status).send({ error: { message: err.message } });
    });
    app.addHook("onRequest", async (request) => {
      (
        request as typeof request & { user: User; organizationId: string }
      ).user = user;
      (
        request as typeof request & { user: User; organizationId: string }
      ).organizationId = organization.id;
    });
    await app.register(internalMcpCatalogRoutes);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  async function makeLocalCatalog() {
    return InternalMcpCatalogModel.create(
      {
        name: "local-server",
        serverType: "local",
        scope: "org",
        localConfig: { dockerImage: "registry.example.com/mcp:latest" },
      },
      { organizationId, authorId: user.id },
    );
  }

  describe("GET /api/internal_mcp_catalog/:id/deployment-yaml-preview", () => {
    test("returns a generated YAML template for a local catalog", async () => {
      const catalog = await makeLocalCatalog();

      const response = await app.inject({
        method: "GET",
        url: `/api/internal_mcp_catalog/${catalog.id}/deployment-yaml-preview`,
      });

      expect(response.statusCode).toBe(200);
      const { yaml } = response.json();
      expect(yaml).toContain("kind: Deployment");
      expect(yaml).toContain("name: mcp-server");
    });

    test("returns 404 for an unknown catalog id", async () => {
      const response = await app.inject({
        method: "GET",
        url: `/api/internal_mcp_catalog/${UNKNOWN_ID}/deployment-yaml-preview`,
      });

      expect(response.statusCode).toBe(404);
      expect(response.json().error.message).toBe("Catalog item not found");
    });

    test("rejects non-local catalogs with 400", async () => {
      const catalog = await InternalMcpCatalogModel.create(
        {
          name: "remote-server",
          serverType: "remote",
          serverUrl: "https://example.com/mcp",
          scope: "org",
        },
        { organizationId, authorId: user.id },
      );

      const response = await app.inject({
        method: "GET",
        url: `/api/internal_mcp_catalog/${catalog.id}/deployment-yaml-preview`,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toBe(
        "Deployment YAML preview is only available for local MCP servers",
      );
    });
  });

  describe("POST /api/internal_mcp_catalog/validate-deployment-yaml", () => {
    test("returns valid:true for a well-formed Deployment manifest", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog/validate-deployment-yaml",
        payload: { yaml: VALID_DEPLOYMENT_YAML },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        valid: true,
        errors: [],
        warnings: expect.any(Array),
      });
    });

    test("returns valid:false with errors for a non-Deployment manifest", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog/validate-deployment-yaml",
        payload: { yaml: "apiVersion: v1\nkind: ConfigMap\n" },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.valid).toBe(false);
      expect(body.errors).toContain('kind must be "Deployment"');
    });

    test("reports a reference to the platform's Secret as an error", async () => {
      // The Kubernetes API is the boundary: stand in for the platform pod read.
      vi.spyOn(
        mcpServerRuntimeManager,
        "getPlatformCredentials",
      ).mockResolvedValue({
        serviceAccounts: new Set(),
        secrets: new Set(["archestra-platform-auth"]),
        persistentVolumeClaims: new Set(),
      });

      const response = await app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog/validate-deployment-yaml",
        payload: {
          yaml: `${VALID_DEPLOYMENT_YAML}      volumes:
        - name: auth
          secret:
            secretName: archestra-platform-auth
`,
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        valid: false,
        errors: [expect.stringContaining('Secret "archestra-platform-auth"')],
      });
    });

    test("rejects an empty yaml body with 400", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog/validate-deployment-yaml",
        payload: { yaml: "" },
      });

      expect(response.statusCode).toBe(400);
    });
  });

  describe("POST /api/internal_mcp_catalog/:id/reset-deployment-yaml", () => {
    test("clears a custom deployment spec and returns a fresh template", async () => {
      const catalog = await InternalMcpCatalogModel.create(
        {
          name: "local-server-with-custom-yaml",
          serverType: "local",
          scope: "org",
          localConfig: {
            dockerImage: "registry.example.com/mcp:latest",
            runtimeTier: "S",
          },
          deploymentSpecYaml: "apiVersion: apps/v1\nkind: Deployment\n",
        },
        { organizationId, authorId: user.id },
      );

      const preview = await app.inject({
        method: "GET",
        url: `/api/internal_mcp_catalog/${catalog.id}/deployment-yaml-preview`,
      });
      expect(preview.json().yaml).toBe(catalog.deploymentSpecYaml);

      const response = await app.inject({
        method: "POST",
        url: `/api/internal_mcp_catalog/${catalog.id}/reset-deployment-yaml`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().yaml).toContain("kind: Deployment");
      expect(response.json().yaml).toContain("cpu: 100m");
      expect(response.json().yaml).toContain("memory: 128Mi");
      const reloaded = await InternalMcpCatalogModel.findById(catalog.id);
      expect(reloaded?.deploymentSpecYaml).toBeNull();
    });

    test("returns 404 for an unknown catalog id", async () => {
      const response = await app.inject({
        method: "POST",
        url: `/api/internal_mcp_catalog/${UNKNOWN_ID}/reset-deployment-yaml`,
      });

      expect(response.statusCode).toBe(404);
      expect(response.json().error.message).toBe("Catalog item not found");
    });

    test("rejects non-local catalogs with 400", async () => {
      const catalog = await InternalMcpCatalogModel.create(
        {
          name: "remote-server",
          serverType: "remote",
          serverUrl: "https://example.com/mcp",
          scope: "org",
        },
        { organizationId, authorId: user.id },
      );

      const response = await app.inject({
        method: "POST",
        url: `/api/internal_mcp_catalog/${catalog.id}/reset-deployment-yaml`,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toBe(
        "Deployment YAML reset is only available for local MCP servers",
      );
    });
  });
});
