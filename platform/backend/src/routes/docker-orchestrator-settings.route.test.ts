import Fastify, { type FastifyInstance } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { vi } from "vitest";
import { auth as betterAuth } from "@/auth/better-auth";
import config from "@/config";
import mcpServerRuntimeManager from "@/k8s/mcp-server-runtime/manager";
import {
  EnvironmentModel,
  InternalMcpCatalogModel,
  OrganizationModel,
} from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { ApiError, type NetworkPolicy } from "@/types";
import environmentRoutes from "./environment";
import internalMcpCatalogRoutes from "./internal-mcp-catalog";
import organizationRoutes from "./organization";

const RESTRICTED: NetworkPolicy = {
  egressMode: "restricted",
  domainPreset: "none",
  allowedDomains: ["example.com"],
  allowedCidrs: [],
};

describe("saving settings Docker does not have", () => {
  let app: FastifyInstance;
  let organizationId: string;

  beforeEach(async ({ makeMember, makeOrganization, makeUser }) => {
    config.orchestrator.backend = "docker";
    // The singleton was built for Kubernetes when this file was loaded.
    vi.spyOn(mcpServerRuntimeManager, "isEnabled", "get").mockReturnValue(
      false,
    );
    const user = await makeUser();
    organizationId = (await makeOrganization()).id;
    await makeMember(user.id, organizationId, { role: "admin" });
    vi.spyOn(betterAuth.api, "getSession").mockResolvedValue({
      user: { id: user.id },
    } as never);

    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.setErrorHandler((error, _request, reply) => {
      const { statusCode, message, type } =
        error instanceof ApiError
          ? error
          : new ApiError(500, (error as Error).message);
      return reply.status(statusCode).send({ error: { message, type } });
    });
    app.addHook("onRequest", async (request) => {
      Object.assign(request, { user, organizationId });
    });
    await app.register(internalMcpCatalogRoutes);
    await app.register(environmentRoutes);
    await app.register(organizationRoutes);
  });

  afterEach(async () => {
    config.orchestrator.backend = "kubernetes";
    config.orchestrator.dockerEnabled = false;
    vi.restoreAllMocks();
    await app.close();
  });

  async function send(
    method: "POST" | "PUT" | "PATCH",
    url: string,
    payload: object,
  ) {
    const response = await app.inject({ method, url, payload });
    return {
      status: response.statusCode,
      message: response.json().error?.message as string | undefined,
    };
  }

  test("a new server with a service account is refused, and nothing is stored", async () => {
    const result = await send("POST", "/api/internal_mcp_catalog", {
      name: "operator-server",
      serverType: "local",
      localConfig: { command: "node", serviceAccount: "operator" },
    });

    expect(result).toEqual({
      status: 400,
      message: 'The service account "operator" needs Kubernetes. Remove it.',
    });
    expect(
      await InternalMcpCatalogModel.findByName("operator-server"),
    ).toBeNull();
  });

  test("a saved unsupported value does not block other edits, and can be removed while another stays", async ({
    makeInternalMcpCatalog,
  }) => {
    const { id } = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
      deploymentSpecYaml: "kind: Deployment",
      localConfig: { command: "node", serviceAccount: "operator" },
    });
    const url = `/api/internal_mcp_catalog/${id}`;

    expect(await send("PUT", url, { description: "edited" })).toMatchObject({
      status: 200,
    });
    expect(
      await send("PUT", url, {
        localConfig: { command: "node", serviceAccount: "other" },
      }),
    ).toMatchObject({ status: 400 });
    expect(await send("PUT", url, { deploymentSpecYaml: null })).toMatchObject({
      status: 200,
    });
    expect(await InternalMcpCatalogModel.findById(id)).toMatchObject({
      deploymentSpecYaml: null,
      localConfig: { serviceAccount: "operator" },
    });
  });

  test("one more unsupported entry in a saved list is refused", async ({
    makeInternalMcpCatalog,
  }) => {
    const envFrom = [{ type: "secret" as const, name: "saved" }];
    const { id } = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
      localConfig: { command: "node", envFrom },
    });
    const save = (entries: object[]) =>
      send("PUT", `/api/internal_mcp_catalog/${id}`, {
        localConfig: { command: "node", envFrom: entries },
      });

    expect(await save(envFrom)).toMatchObject({ status: 200 });
    expect(
      await save([...envFrom, { type: "configMap", name: "saved" }]),
    ).toMatchObject({
      status: 400,
      message: expect.stringContaining('ConfigMap "saved"'),
    });
  });

  test("a server cannot move into an environment that needs Kubernetes", async ({
    makeInternalMcpCatalog,
  }) => {
    const environment = await EnvironmentModel.create({
      organizationId,
      name: "restricted",
      networkPolicy: RESTRICTED,
    });
    const { id } = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
      localConfig: { command: "node" },
    });

    expect(
      await send("PUT", `/api/internal_mcp_catalog/${id}`, {
        environmentId: environment.id,
      }),
    ).toMatchObject({
      status: 400,
      message: expect.stringContaining("Limiting egress"),
    });
  });

  test("a server cannot be shared with an environment that needs Kubernetes", async () => {
    const { id } = await EnvironmentModel.create({
      organizationId,
      name: "restricted",
      networkPolicy: RESTRICTED,
    });

    expect(
      await send("POST", "/api/internal_mcp_catalog", {
        name: "shared",
        serverType: "local",
        localConfig: { command: "node" },
        sharedEnvironmentIds: [id],
      }),
    ).toMatchObject({
      status: 400,
      message: expect.stringContaining("Limiting egress"),
    });
  });

  test("an environment of another organization is not described in the refusal", async ({
    makeInternalMcpCatalog,
    makeOrganization,
  }) => {
    const foreign = await EnvironmentModel.create({
      organizationId: (await makeOrganization()).id,
      name: "foreign",
      namespace: "their-namespace",
    });
    const { id } = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
      localConfig: { command: "node" },
    });

    const { status, message } = await send(
      "PUT",
      `/api/internal_mcp_catalog/${id}`,
      { environmentId: foreign.id },
    );

    expect(status).toBeGreaterThanOrEqual(400);
    expect(message).not.toContain("their-namespace");
  });

  test("a changed default egress restarts the servers that inherit it, a removed namespace none", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    config.orchestrator.dockerEnabled = true;
    vi.spyOn(mcpServerRuntimeManager, "isEnabled", "get").mockReturnValue(true);
    vi.spyOn(mcpServerRuntimeManager, "getOrLoadDeployment").mockResolvedValue(
      undefined,
    );
    const restart = vi
      .spyOn(mcpServerRuntimeManager, "restartServer")
      .mockResolvedValue(undefined);
    const inheriting = await EnvironmentModel.create({
      organizationId,
      name: "inheriting",
    });
    const servers: string[] = [];
    for (const environmentId of [null, inheriting.id]) {
      const { id: catalogId } = await makeInternalMcpCatalog({
        organizationId,
        environmentId,
        serverType: "local",
        localConfig: { command: "node" },
      });
      servers.push((await makeMcpServer({ catalogId })).id);
    }
    const url = "/api/organization/default-environment";
    const setNamespace = () =>
      OrganizationModel.patch(organizationId, {
        defaultEnvironmentNamespace: "team",
      });

    await setNamespace();
    expect(await send("PATCH", url, { namespace: null })).toMatchObject({
      status: 200,
    });
    expect(restart).not.toHaveBeenCalled();

    await setNamespace();
    expect(
      await send("PATCH", url, {
        namespace: null,
        networkPolicy: { ...RESTRICTED, egressMode: "off", allowedDomains: [] },
      }),
    ).toMatchObject({ status: 200 });
    expect(restart.mock.calls.map(([id]) => id).sort()).toEqual(servers.sort());
  });

  test("an environment takes open or closed egress only, and no namespace", async () => {
    expect(
      await send("POST", "/api/environments", {
        name: "a",
        networkPolicy: RESTRICTED,
      }),
    ).toMatchObject({ status: 400 });
    expect(
      await send("POST", "/api/environments", { name: "b", namespace: "team" }),
    ).toMatchObject({
      status: 400,
      message: expect.stringContaining('namespace "team"'),
    });
    expect(
      await send("POST", "/api/environments", {
        name: "c",
        networkPolicy: { ...RESTRICTED, egressMode: "off", allowedDomains: [] },
      }),
    ).toMatchObject({ status: 200 });
  });

  test("a saved environment with a namespace can still be renamed", async () => {
    const { id } = await EnvironmentModel.create({
      organizationId,
      name: "old",
      namespace: "team",
    });

    expect(
      await send("PATCH", `/api/environments/${id}`, {
        name: "new",
        namespace: "team",
        networkPolicy: null,
      }),
    ).toMatchObject({ status: 200 });
    expect(
      await send("PATCH", `/api/environments/${id}`, {
        networkPolicy: RESTRICTED,
      }),
    ).toMatchObject({ status: 400 });
  });

  test("an environment cannot drop its own policy for a default that needs Kubernetes", async () => {
    await OrganizationModel.patch(organizationId, {
      defaultNetworkPolicy: RESTRICTED,
    });
    const { id } = await EnvironmentModel.create({
      organizationId,
      name: "open",
      networkPolicy: { ...RESTRICTED, egressMode: "unrestricted" },
    });

    expect(
      await send("PATCH", `/api/environments/${id}`, { networkPolicy: null }),
    ).toMatchObject({
      status: 400,
      message: expect.stringContaining("Limiting egress"),
    });
  });

  test("a refused edit leaves the saved secrets as they were", async ({
    makeInternalMcpCatalog,
  }) => {
    const { id } = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
      localConfig: { command: "node" },
    });
    const save = (value: string, extra = {}) =>
      send("PUT", `/api/internal_mcp_catalog/${id}`, {
        localConfig: {
          command: "node",
          environment: [
            {
              key: "TOKEN",
              type: "secret",
              promptOnInstallation: false,
              value,
            },
          ],
          ...extra,
        },
      });
    const saved = async () => {
      const item = await InternalMcpCatalogModel.findById(id);
      return item?.localConfig?.environment?.[0]?.value;
    };

    expect(await save("first")).toMatchObject({ status: 200 });
    expect(await saved()).toBe("first");
    expect(await save("second", { nodePort: 30_000 })).toMatchObject({
      status: 400,
    });
    expect(await saved()).toBe("first");
  });

  test("idle hibernation cannot be turned on", async () => {
    expect(
      await send("PATCH", "/api/organization/mcp-settings", {
        mcpIdleHibernationEnabled: true,
      }),
    ).toEqual({
      status: 400,
      message: "Idle hibernation needs Kubernetes.",
    });
  });

  test("the organization's default policy is held to the same rule", async () => {
    expect(
      await send("PATCH", "/api/organization/default-environment", {
        networkPolicy: RESTRICTED,
      }),
    ).toMatchObject({ status: 400 });
    expect(
      (await OrganizationModel.getById(organizationId))?.defaultNetworkPolicy,
    ).toBeNull();
  });
});
