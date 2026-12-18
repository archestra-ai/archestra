/**
 * A named environment's own connection of a battery, through to a decision
 * and to the credential a helper consult reads: the environment includes a
 * bundled battery in its own policy, binds its own credential, and the
 * organization's policy, its credentials and the other environments stay as
 * they were.
 */
import { ADMIN_ROLE_NAME } from "@archestra/shared";
import { vi } from "vitest";
import config from "@/config";
import { createFastifyInstance } from "@/fastify-instance";
import EnvironmentModel from "@/models/environment";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaBatteryInstallModel from "@/models/openappa-battery-install";
import OpenAppaEnvironmentCredentialBindingModel from "@/models/openappa-environment-credential-binding";
import RuntimeCredentialConnectionModel from "@/models/runtime-credential-connection";
import RuntimeCredentialDefinitionModel from "@/models/runtime-credential-definition";
import ToolModel from "@/models/tool";
import internalMcpCatalogRoutes from "@/routes/internal-mcp-catalog";
import { sandboxRuntimeService } from "@/sandbox-runtime/sandbox-runtime-service";
import { guardrailsPolicyService } from "@/services/guardrails-policy";
import { previewServerGuardrailsMove } from "@/services/openappa-server-carry-over";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { openappaBatteriesService } from "./batteries";
import { declareExistingInstalls } from "./declare-installs";
import { openappaHelperBridge } from "./helper-bridge";
import { parsePolicyToml } from "./policy-text";

const GITHUB_TOKEN = "APPA_PROVIDER_GITHUB_TOKEN";
const ROOT = "[policy]\nversion = 2\n";

describe("an environment's own connection of a battery", () => {
  const openappa = { ...config.openappa };
  const sandbox = config.codeRuntime.enabled;
  let organizationId: string;
  let userId: string;
  let launchId: string;
  let exploreId: string;
  let inDefault: string;
  let inLaunch: string;

  beforeEach(async ({ makeOrganization, makeAdmin, makeMember }) => {
    config.openappa.enabled = true;
    organizationId = (await makeOrganization()).id;
    const admin = await makeAdmin();
    userId = admin.id;
    await makeMember(userId, organizationId, { role: ADMIN_ROLE_NAME });
    launchId = (
      await EnvironmentModel.create({ organizationId, name: "Launch" })
    ).id;
    exploreId = (
      await EnvironmentModel.create({ organizationId, name: "Explore" })
    ).id;
    inDefault = await server("github", null);
    await server("github", exploreId);
    inLaunch = await server("github", launchId);
    await guardrailsPolicyService.update({
      organizationId,
      userId,
      expectedRevision: 0,
      content: ROOT,
    });
  });

  afterEach(() => {
    config.openappa = { ...openappa };
    config.codeRuntime.enabled = sandbox;
    vi.restoreAllMocks();
  });

  test("rules that environment's servers alone and leaves the organization's policy as it was", async () => {
    await connect(inLaunch);

    // The battery is written in Launch's own policy, not in the organization's.
    expect((await guardrailsPolicyService.get(organizationId)).content).toBe(
      ROOT,
    );
    const level = await guardrailsPolicyService.getLevel({
      organizationId,
      environment: launchId,
    });
    expect(parsePolicyToml(level.content)?.include).toEqual([
      "batteries/github/appa.toml",
    ]);

    const { batteries } =
      await openappaBatteriesService.policyDeclarations(organizationId);
    expect(batteries).toHaveLength(1);
    expect(batteries[0]).toMatchObject({
      name: "github",
      organization: false,
      composed: true,
      connections: [
        {
          environment: launchId,
          ready: false,
          status: "missing_credentials",
          credentials: [{ variable: GITHUB_TOKEN, key: null }],
          servers: [{ target: "github", environment: launchId }],
        },
      ],
    });

    // Its rules reach Launch's server and no other server of that name.
    const names = await ruledNames();
    expect(names.some((name) => name.includes(`.${launchId}`))).toBe(true);
    expect(names.some((name) => name.includes(`.${exploreId}`))).toBe(false);
    expect(names).not.toContain("mcp/github/get_me");
    expect(await decide(`github.${launchId}__get_me`)).toBe("passed");
    expect(await decide("github__get_me")).not.toBe("passed");
    expect(await decide(`github.${exploreId}__get_me`)).not.toBe("passed");
  });

  test("looks things up with that environment's credential, and the organization's everywhere else", async () => {
    config.codeRuntime.enabled = true;
    await connect(inLaunch);
    await credential("launch-token");
    await openappaBatteriesService.setCredentialBinding({
      userId,
      organizationId,
      variable: GITHUB_TOKEN,
      key: "launch-token",
      environment: launchId,
    });

    // The organization binds nothing: the lookups are written for Launch alone.
    const { batteries, credentialBindings, environmentCredentialBindings } =
      await openappaBatteriesService.policyDeclarations(organizationId);
    expect(credentialBindings).toEqual([]);
    expect(environmentCredentialBindings).toEqual([
      { environment: launchId, variable: GITHUB_TOKEN, key: "launch-token" },
    ]);
    expect(batteries[0]).toMatchObject({
      status: "active",
      connections: [{ environment: launchId, ready: true, status: "active" }],
    });
    const routed = await routedNames();
    expect(routed.length).toBeGreaterThan(0);
    expect(routed.every((name) => name.includes(`.${launchId}`))).toBe(true);
    expect(await consultValue(`mcp/github.${launchId}/get_file_contents`)).toBe(
      "launch-token-value",
    );

    // The organization connects it too, with a credential of its own.
    await openappaBatteriesService.createInstall({
      userId,
      organizationId,
      install: {
        batteryName: "github",
        catalogId: inDefault,
        packageHash: null,
      },
    });
    await credential("organization-token");
    await openappaBatteriesService.setCredentialBinding({
      userId,
      organizationId,
      variable: GITHUB_TOKEN,
      key: "organization-token",
    });
    expect(await consultValue("mcp/github/get_file_contents")).toBe(
      "organization-token-value",
    );
    // Explore has no connection of its own: it follows the organization's.
    expect(
      await consultValue(`mcp/github.${exploreId}/get_file_contents`),
    ).toBe("organization-token-value");
    expect(await consultValue(`mcp/github.${launchId}/get_file_contents`)).toBe(
      "launch-token-value",
    );
    // An audience lookup names no tool: the organization's connection answers.
    expect(await consultValue(null)).toBe("organization-token-value");

    // Without its own credential, Launch follows the organization's again.
    await openappaBatteriesService.setCredentialBinding({
      userId,
      organizationId,
      variable: GITHUB_TOKEN,
      key: null,
      environment: launchId,
    });
    expect(await consultValue(`mcp/github.${launchId}/get_file_contents`)).toBe(
      "organization-token-value",
    );
  });

  test("an audience lookup, which names no call, is refused rather than answered with another environment's credential when several environments connect it and the organization does not", async () => {
    config.codeRuntime.enabled = true;
    const inExplore = (
      await InternalMcpCatalogModel.findWithEnvironment(organizationId)
    ).find(
      (catalog) =>
        catalog.environmentId === exploreId && catalog.name === "github",
    );
    await connect(inLaunch);
    await connect(inExplore?.id ?? "");
    for (const [environment, key] of [
      [launchId, "launch-token"],
      [exploreId, "explore-token"],
    ] as const) {
      await credential(key);
      await openappaBatteriesService.setCredentialBinding({
        userId,
        organizationId,
        variable: GITHUB_TOKEN,
        key,
        environment,
      });
    }
    // A consult about a call still reads its own environment's credential.
    expect(
      await consultValue(`mcp/github.${exploreId}/get_file_contents`),
    ).toBe("explore-token-value");
    expect(await consultValue(`mcp/github.${launchId}/get_file_contents`)).toBe(
      "launch-token-value",
    );
    const [owner] = await OpenAppaBatteryInstallModel.list(organizationId);
    const run = vi.spyOn(sandboxRuntimeService, "runCommand");
    run.mockClear();
    const outcome = await openappaHelperBridge.consult({
      installId: owner.id,
      externalName: "github",
      request: JSON.stringify({
        version: 1,
        kind: "audience",
        name: "github",
        artifact: { selector: "repo/acme/app/collaborators" },
      }),
    });
    expect(outcome).toMatchObject({ kind: "failed", cause: "credential" });
    expect(run).not.toHaveBeenCalled();
  });

  test("the startup step that declares legacy install rows leaves an environment's own connection and its credential where they are", async () => {
    await connect(inLaunch);
    await credential("launch-token");
    await openappaBatteriesService.setCredentialBinding({
      userId,
      organizationId,
      variable: GITHUB_TOKEN,
      key: "launch-token",
      environment: launchId,
    });
    await composed();
    const before = await guardrailsPolicyService.get(organizationId);

    await declareExistingInstalls();

    // The organization's policy and bindings stay as they were.
    const after = await guardrailsPolicyService.get(organizationId);
    expect(after.revision).toBe(before.revision);
    expect(after.content).toBe(ROOT);
    const { credentialBindings, batteries } =
      await openappaBatteriesService.policyDeclarations(organizationId);
    expect(credentialBindings).toEqual([]);
    expect(batteries[0]).toMatchObject({
      organization: false,
      connections: [{ environment: launchId, ready: true }],
    });
  });

  test("leaves with the last server it was bound to there, and its saved credential stays", async () => {
    await connect(inLaunch);
    await credential("launch-token");
    await openappaBatteriesService.setCredentialBinding({
      userId,
      organizationId,
      variable: GITHUB_TOKEN,
      key: "launch-token",
      environment: launchId,
    });
    const [install] = await OpenAppaBatteryInstallModel.list(organizationId);

    await openappaBatteriesService.deleteInstall({
      userId,
      organizationId,
      id: install.id,
    });

    const level = await guardrailsPolicyService.getLevel({
      organizationId,
      environment: launchId,
    });
    expect(parsePolicyToml(level.content)?.include ?? []).toEqual([]);
    expect(
      (await openappaBatteriesService.policyDeclarations(organizationId))
        .batteries,
    ).toEqual([]);
    expect(
      await OpenAppaEnvironmentCredentialBindingModel.list(organizationId),
    ).toHaveLength(1);
  });

  test("is refused for the built-in environment, an uploaded package and a reader of the environment", async ({
    makeUser,
    makeMember,
  }) => {
    await expect(connect(inDefault)).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      guardrailsPolicyService.validateLevel(
        `${ROOT}include = ["batteries/github@sha256-${"a".repeat(64)}/appa.toml"]\n`,
        { organizationId, environment: launchId },
      ),
    ).resolves.toMatchObject({ valid: false });

    // Binding takes the right to change that environment's policy.
    const member = await makeUser();
    await makeMember(member.id, organizationId, { role: "member" });
    await credential("launch-token");
    await expect(
      openappaBatteriesService.setCredentialBinding({
        userId: member.id,
        organizationId,
        variable: GITHUB_TOKEN,
        key: "launch-token",
        environment: launchId,
      }),
    ).rejects.toMatchObject({ statusCode: expect.any(Number) });
    expect(
      await OpenAppaEnvironmentCredentialBindingModel.list(organizationId),
    ).toEqual([]);
  });

  test("follows a moved server without its credential; asked to, the move brings the credential; a connection the environment it goes to has is never replaced", async () => {
    const review = await EnvironmentModel.create({
      organizationId,
      name: "Review",
    });
    const vault = await EnvironmentModel.create({
      organizationId,
      name: "Vault",
    });
    const bind = (environment: string, key: string) =>
      openappaBatteriesService.setCredentialBinding({
        userId,
        organizationId,
        variable: GITHUB_TOKEN,
        key,
        environment,
      });
    const bindings = async () =>
      (await OpenAppaEnvironmentCredentialBindingModel.list(organizationId))
        .map(({ environmentRef, credentialKey }) => ({
          environment: environmentRef,
          key: credentialKey,
        }))
        .sort((a, b) => a.environment.localeCompare(b.environment));
    const connected = async (environment: string) =>
      parsePolicyToml(
        (
          await guardrailsPolicyService.getLevel({
            organizationId,
            environment,
          })
        ).content,
      )?.include ?? [];
    const preview = (catalogId: string, environmentId: string) =>
      previewServerGuardrailsMove({
        organizationId,
        userId,
        catalogId,
        environmentId,
      });
    await credential("launch-token");
    await credential("vault-token");
    // Vault connects GitHub for itself, with a credential of its own.
    await connect(await server("vault_github", vault.id));
    await bind(vault.id, "vault-token");
    const acme = await server("acme_github", launchId);
    await connect(acme);
    await bind(launchId, "launch-token");

    const app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      Object.assign(request, {
        user: { id: userId },
        organizationId,
        auditOccurredAt: new Date(),
      });
    });
    await app.register(internalMcpCatalogRoutes);
    const move = async (
      catalogId: string,
      environmentId: string,
      batteriesOnMove?: "bring",
    ) => {
      const moved = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${catalogId}`,
        payload: { environmentId, ...(batteriesOnMove && { batteriesOnMove }) },
      });
      expect(moved.statusCode).toBe(200);
    };
    try {
      // Review connects nothing: the battery goes along, its credential stays.
      expect((await preview(acme, review.id)).batteries).toEqual([
        {
          battery: "github",
          credentials: ["launch-token"],
          target: "none",
          targetCredentials: [],
          canBring: true,
        },
      ]);
      await move(acme, review.id);
      expect(await connected(review.id)).toEqual([
        "batteries/github/appa.toml",
      ]);
      // It leaves Launch with the last server it was bound to there.
      expect(await connected(launchId)).toEqual([]);
      expect(await bindings()).toEqual(
        [
          { environment: launchId, key: "launch-token" },
          { environment: vault.id, key: "vault-token" },
        ].sort((a, b) => a.environment.localeCompare(b.environment)),
      );
      expect(await decide(`acme_github.${review.id}__get_me`)).toBe("passed");

      // Vault has its own connection: the server reads it, and nothing is
      // brought over it, even when the move asks.
      expect((await preview(acme, vault.id)).batteries).toEqual([
        {
          battery: "github",
          credentials: [],
          target: "own",
          targetCredentials: ["vault-token"],
          canBring: false,
        },
      ]);
      await move(acme, vault.id, "bring");
      expect(await connected(review.id)).toEqual([]);
      expect(await bindings()).toHaveLength(2);
      expect(await decide(`acme_github.${vault.id}__get_me`)).toBe("passed");

      // Asked to, a move binds the credential where the server goes.
      const beta = await server("beta_github", launchId);
      await connect(beta);
      await move(beta, review.id, "bring");
      expect(await connected(review.id)).toEqual([
        "batteries/github/appa.toml",
      ]);
      expect(await bindings()).toContainEqual({
        environment: review.id,
        key: "launch-token",
      });
      const { batteries } =
        await openappaBatteriesService.policyDeclarations(organizationId);
      expect(
        batteries[0]?.connections.find(
          ({ environment }) => environment === review.id,
        ),
      ).toMatchObject({ ready: true, status: "active" });
    } finally {
      await app.close();
    }
  });

  // ===

  async function server(name: string, environmentId: string | null) {
    const catalog = await InternalMcpCatalogModel.create(
      {
        name,
        serverType: "remote",
        serverUrl: "https://server.example.com/mcp",
        scope: "org",
        environmentId,
      },
      { organizationId },
    );
    for (const tool of ["get_me", "get_file_contents"])
      await ToolModel.createToolIfNotExists({
        name: `${name}__${tool}`,
        description: "tool",
        parameters: {},
        catalogId: catalog.id,
      });
    return catalog.id;
  }

  function connect(catalogId: string) {
    return openappaBatteriesService.createInstall({
      userId,
      organizationId,
      install: {
        batteryName: "github",
        catalogId,
        packageHash: null,
        connection: "own",
      },
    });
  }

  async function credential(key: string) {
    await RuntimeCredentialDefinitionModel.create({
      organizationId,
      createdBy: userId,
      definition: {
        key,
        name: key,
        kind: "secret",
        description: "",
        icon: null,
        allowPersonal: false,
        allowOrganization: true,
      },
    });
    await RuntimeCredentialConnectionModel.upsert({
      organizationId,
      scope: "organization",
      userId: null,
      credentialId: key,
      value: `${key}-value`,
    });
  }

  async function composed() {
    await openappaBatteriesService.recompileOrganizations([organizationId]);
    const policy =
      await openappaBatteriesService.getEffectivePolicy(organizationId);
    expect(policy.lastError).toBeNull();
    return policy.content;
  }

  /** The names the composed policy's rules are written under. */
  async function ruledNames(): Promise<string[]> {
    const policy = parsePolicyToml(await composed())?.policy as
      | { tool?: Array<{ name?: string }> }
      | undefined;
    return (policy?.tool ?? []).flatMap(({ name }) => name ?? []);
  }

  /** The names of the composed rules that ask an annotator of the battery. */
  async function routedNames(): Promise<string[]> {
    const policy = parsePolicyToml(await composed())?.policy as
      | { tool?: Array<{ name?: string; annotator?: string }> }
      | undefined;
    return (policy?.tool ?? []).flatMap(({ name, annotator }) =>
      name && annotator?.startsWith("github.") ? [name] : [],
    );
  }

  async function decide(tool: string): Promise<string> {
    const native = await import("@archestra/openappa-rs");
    const response = JSON.parse(
      await native.replayOpenappaPolicy(
        JSON.stringify({
          content: await composed(),
          files: [
            {
              path: "call.appa",
              content: `mcp/${tool.replace("__", "/")} {\n}\nexpect allow\n`,
            },
          ],
        }),
      ),
    ) as { files: Array<{ status: string }> };
    return response.files[0]?.status ?? "missing";
  }

  /**
   * The credential value a helper consult about `tool` runs with; an
   * audience lookup, which names no tool, for null.
   */
  async function consultValue(tool: string | null): Promise<string | null> {
    await composed();
    vi.spyOn(sandboxRuntimeService, "attach").mockResolvedValue(undefined);
    const run = vi
      .spyOn(sandboxRuntimeService, "runCommand")
      .mockResolvedValue({
        exitCode: 0,
        stdout: "{}",
        stderr: "",
        durationMs: 1,
        timedOut: false,
        truncated: false,
      });
    const installs = await OpenAppaBatteryInstallModel.list(organizationId);
    const owner = installs
      .filter((install) => install.batteryName === "github")
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() ||
          a.id.localeCompare(b.id),
      )[0];
    const outcome = await openappaHelperBridge.consult({
      installId: owner.id,
      externalName: tool === null ? "github" : "github.repository-visibility",
      request: JSON.stringify(
        tool === null
          ? {
              version: 1,
              kind: "audience",
              name: "github",
              artifact: { selector: "repo/acme/app/collaborators" },
            }
          : {
              version: 1,
              kind: "annotation",
              name: "github.repository-visibility",
              artifact: {
                args: { name: tool, arguments: { owner: "acme", repo: "app" } },
                context: {},
              },
            },
      ),
    });
    expect(outcome.kind).toBe("answered");
    const secret = run.mock.calls
      .at(-1)?.[0]
      .secretEnv?.find(({ name }) => name === GITHUB_TOKEN);
    return secret?.value ?? null;
  }
});
