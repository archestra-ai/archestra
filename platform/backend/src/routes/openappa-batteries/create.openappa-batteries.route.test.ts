import type { PolicyEditInput } from "@archestra/openappa-rs";
import { ADMIN_ROLE_NAME, ARCHESTRA_MCP_CATALOG_ID } from "@archestra/shared";
import { eq } from "drizzle-orm";
import config from "@/config";
import db, { schema } from "@/database";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import EnvironmentModel from "@/models/environment";
import OpenAppaBatteryPackageModel from "@/models/openappa-battery-package";
import OpenAppaEffectivePolicyModel from "@/models/openappa-effective-policy";
import RuntimeCredentialConnectionModel from "@/models/runtime-credential-connection";
import RuntimeCredentialDefinitionModel from "@/models/runtime-credential-definition";
import ToolModel from "@/models/tool";
import { ARCHESTRA_BATTERY } from "@/openappa/archestra-audience";
import { openappaBatteriesService } from "@/openappa/batteries";
import { bundledEntry, openappaDeclarations } from "@/openappa/declarations";
import { serverAliases } from "@/openappa/environment-identities";
import { openappaFailure } from "@/openappa/failure";
import {
  deleteRuntimeCredentialConnection,
  deleteRuntimeCredentialDefinition,
  setRuntimeCredentialConnection,
} from "@/services/agent-runtime/runtime-credentials";
import {
  guardrailsPolicyService,
  UNDECLARED_TOOL_ANNOTATOR,
} from "@/services/guardrails-policy";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { registerRoutePermissions } from "@/test/route-permissions";
import routes from "./openappa-batteries.routes";

const PACKAGE_FILES = [
  {
    path: "appa-package.toml",
    text: 'schema = 1\nname = "github"\ndescription = "Our GitHub rules"\n[battery]\npolicy = "appa.toml"\nhosts = []\nnamespaces = ["github"]\n',
  },
  {
    path: "appa.toml",
    text: '[policy]\nversion = 2\n[[policy.tool]]\nname = "mcp/github/get_me"\ndelta = {}\n',
  },
];

/** A package under its own name that governs the shared `acme` namespace. */
const sharedNamespacePackage = (name: string, tool: string) => [
  {
    path: "appa-package.toml",
    text: `schema = 1\nname = "${name}"\ndescription = "Governs acme"\n[battery]\npolicy = "appa.toml"\nhosts = []\nnamespaces = ["acme"]\n`,
  },
  {
    path: "appa.toml",
    text: `[policy]\nversion = 2\n[[policy.tool]]\nname = "mcp/acme/${tool}"\ndelta = {}\n`,
  },
];

describe("guardrails batteries", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let adminId: string;
  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    organizationId = (await makeOrganization()).id;
    const user = await makeUser();
    adminId = user.id;
    await makeMember(user.id, organizationId, { role: ADMIN_ROLE_NAME });
    config.openappa.enabled = true;
    // The shipped default governs the built-in tools, as every deployment seeds them.
    await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      Object.assign(request, { user, organizationId });
    });
    registerAuditLogHook(app);
    registerRoutePermissions(app);
    await app.register(routes);
  });
  afterEach(async () => {
    await app.close();
  });

  const bindGithubToken = async () => {
    await RuntimeCredentialDefinitionModel.create({
      // Not shared with the organization, which a new credential is by
      // default: these tests decide who else may use it.
      initialPermissionGrants: [],
      organizationId,
      createdBy: adminId,
      definition: {
        key: "github-token",
        name: "GitHub token",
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
      credentialId: "github-token",
      value: "ghp_test",
    });
    return { APPA_PROVIDER_GITHUB_TOKEN: "github-token" };
  };

  /** Bind a helper variable organization-wide, or unbind it with a null key. */
  const bindCredential = (variable: string, key: string | null) =>
    app.inject({
      method: "PUT",
      url: `/api/openappa/credential-bindings/${variable}`,
      payload: { key },
    });

  /** Store a package the way the retired upload route used to. */
  const upload = (
    name: string,
    files: Array<{ path: string; text: string }>,
    userId = adminId,
  ) =>
    openappaBatteriesService.uploadPackage({
      userId,
      organizationId,
      name,
      files,
    });

  /** One battery of a declarations view a binding answered with. */
  const batteryIn = (response: { json: () => unknown }, name: string) =>
    (response.json() as { batteries: Array<{ name: string }> }).batteries.find(
      (battery) => battery.name === name,
    );

  /** The declarations view, less the batteries the shipped default includes. */
  const declarations = async () => {
    const view = (
      await app.inject({
        method: "GET",
        url: "/api/openappa/policy-declarations",
      })
    ).json();
    return {
      ...view,
      batteries: view.batteries.filter(
        (battery: { entry: string }) =>
          !SHIPPED_ENTRIES.includes(battery.entry),
      ),
    };
  };

  /** The credential values a dispatch in this organization carries now. */
  const dispatchCredentials = async () => {
    const effective = await OpenAppaEffectivePolicyModel.find(organizationId);
    return (
      await openappaDeclarations.dispatchPolicy({
        organizationId,
        content: effective?.content ?? "",
      })
    ).credentials;
  };

  /** The derived rows a recompose left, in the order the model returns them. */
  const installRows = async () =>
    (await openappaBatteriesService.listBatteries(organizationId))
      .filter(
        (battery) =>
          battery.name !== ARCHESTRA_BATTERY &&
          battery.name !== CODING_BATTERY &&
          battery.name !== CLAUDE_CODE_BATTERY,
      )
      .flatMap((battery) => battery.installs);

  test("an install declares the battery and joins the composed policy once its credential is bound", async ({
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "GitHub Prod",
    });
    await makeTool({
      catalogId: catalog.id,
      name: "github_prod__get_me",
      rawName: "get_me",
    });
    const listed = await app.inject({
      method: "GET",
      url: "/api/openappa/batteries",
    });
    expect(listed.statusCode).toBe(200);
    expect(
      listed
        .json()
        .find((battery: { name: string }) => battery.name === "github"),
    ).toMatchObject({
      source: "bundled",
      credentials: ["APPA_PROVIDER_GITHUB_TOKEN"],
      installs: [],
    });

    const created = await app.inject({
      method: "POST",
      url: "/api/openappa/battery-installs",
      payload: { batteryName: "github", catalogId: catalog.id },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({
      name: "github",
      entry: "batteries/github/appa.toml",
      source: "bundled",
      packageHash: null,
      status: "missing_credentials",
      servers: [{ target: "github_prod", catalogId: catalog.id }],
    });
    // The wizard wrote a declaration: the root spells the entry and the alias.
    const root = await guardrailsPolicyService.get(organizationId);
    expect(root.content).toContain("batteries/github/appa.toml");
    expect(await declarations()).toMatchObject({
      rootRevision: root.revision,
      lastError: null,
      managedInGithub: false,
      batteries: [{ name: "github", status: "missing_credentials" }],
    });
    const inactive = await OpenAppaEffectivePolicyModel.find(organizationId);
    expect(inactive).toMatchObject({
      rootRevision: root.revision,
      lastError: null,
    });

    await bindGithubToken();
    const [row] = await installRows();
    const updated = await bindCredential(
      "APPA_PROVIDER_GITHUB_TOKEN",
      "github-token",
    );
    expect(updated.statusCode).toBe(200);
    expect(batteryIn(updated, "github")).toMatchObject({
      status: "active",
      credentials: [
        {
          variable: "APPA_PROVIDER_GITHUB_TOKEN",
          key: "github-token",
          source: "binding",
        },
      ],
    });
    // The row keeps its identity across the recompose the edit triggered.
    expect((await installRows())[0].id).toBe(row.id);
    const active = await OpenAppaEffectivePolicyModel.find(organizationId);
    expect(active?.installFingerprint).not.toBe(inactive?.installFingerprint);
    expect(active?.contentHash).not.toBe(inactive?.contentHash);
    expect(active).toMatchObject({ lastError: null });
    await expect(
      openappaBatteriesService
        .getEffectivePolicy(organizationId)
        .then((policy) => policy.content),
    ).resolves.toBe(active?.content);

    // The install follows the credential's organization value.
    await deleteRuntimeCredentialConnection({
      organizationId,
      userId: adminId,
      credentialId: "github-token",
      scope: "organization",
    });
    const stranded = await OpenAppaEffectivePolicyModel.find(organizationId);
    expect(stranded?.installFingerprint).not.toBe(active?.installFingerprint);
    await setRuntimeCredentialConnection({
      organizationId,
      userId: adminId,
      credentialId: "github-token",
      scope: "organization",
      value: "ghp_rotated",
    });
    expect(
      (await OpenAppaEffectivePolicyModel.find(organizationId))
        ?.installFingerprint,
    ).toBe(active?.installFingerprint);
    // Deleting the definition strands the binding and deactivates the install.
    await deleteRuntimeCredentialDefinition({
      organizationId,
      key: "github-token",
    });
    expect(
      (await OpenAppaEffectivePolicyModel.find(organizationId))
        ?.installFingerprint,
    ).toBe(stranded?.installFingerprint);

    // Unbinding the catalog leaves the declaration without a server.
    const unbound = await app.inject({
      method: "PATCH",
      url: `/api/openappa/battery-installs/${row.id}`,
      payload: { enabled: false },
    });
    expect(unbound.json()).toMatchObject({ servers: [] });
    expect(
      (await guardrailsPolicyService.get(organizationId)).content,
    ).toContain("batteries/github/appa.toml");

    const records = (
      await db
        .select()
        .from(schema.auditLogsTable)
        .where(eq(schema.auditLogsTable.organizationId, organizationId))
    ).filter((record) => record.action.startsWith("openappaBatteryInstall"));
    expect(records.map((record) => record.action).sort()).toEqual([
      "openappaBatteryInstall.created",
      "openappaBatteryInstall.updated",
    ]);
    // A declaration has no id of its own, so each write names the row it made,
    // falling back to the battery once the unbind leaves no row to name.
    expect(records.map((record) => record.resourceId)).toEqual([
      row.id,
      "github",
    ]);
  });

  test("deleting the last install of a battery removes its declaration", async ({
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const first = await makeInternalMcpCatalog({
      organizationId,
      name: "GitHub Prod",
    });
    await makeTool({
      catalogId: first.id,
      name: "github_prod__get_me",
      rawName: "get_me",
    });
    const second = await makeInternalMcpCatalog({
      organizationId,
      name: "GitHub Staging",
    });
    await makeTool({
      catalogId: second.id,
      name: "github_staging__get_me",
      rawName: "get_me",
    });
    for (const catalog of [first, second])
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/openappa/battery-installs",
            payload: { batteryName: "github", catalogId: catalog.id },
          })
        ).statusCode,
      ).toBe(200);
    // One declaration, one row per catalog it governs.
    const rows = await installRows();
    expect(rows.map((install) => install.catalogId).sort()).toEqual(
      [first.id, second.id].sort(),
    );
    for (const row of rows)
      expect(
        (
          await app.inject({
            method: "DELETE",
            url: `/api/openappa/battery-installs/${row.id}`,
          })
        ).statusCode,
      ).toBe(200);
    expect(await declarations()).toMatchObject({ batteries: [] });
    expect(
      (await guardrailsPolicyService.get(organizationId)).content,
    ).not.toContain("batteries/github/appa.toml");
  });

  test("removing one battery leaves the alias another included battery declares", async ({
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Acme prod",
    });
    await makeTool({
      catalogId: catalog.id,
      name: "acme_prod__list",
      rawName: "list",
    });
    // Two packages governing one namespace: the alias is both their server list.
    for (const [name, tool] of [
      ["acme", "list"],
      ["acme-extra", "read"],
    ]) {
      const uploaded = await upload(name, sharedNamespacePackage(name, tool));
      const created = await app.inject({
        method: "POST",
        url: "/api/openappa/battery-installs",
        payload: {
          batteryName: name,
          catalogId: catalog.id,
          packageHash: uploaded.contentHash,
        },
      });
      expect(created.statusCode, created.body).toBe(200);
      expect(created.json()).toMatchObject({ status: "active" });
    }
    const dropped = (await installRows()).find(
      (row) => row.batteryName === "acme",
    );
    if (!dropped) throw new Error("the acme battery derived no row");
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/api/openappa/battery-installs/${dropped.id}`,
        })
      ).statusCode,
    ).toBe(200);
    expect(await declarations()).toMatchObject({
      batteries: [
        {
          name: "acme-extra",
          status: "active",
          servers: [{ target: "acme_prod", catalogId: catalog.id }],
        },
      ],
    });
  });

  test("one binding serves every included battery that reads the variable", async ({
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const github = await makeInternalMcpCatalog({
      organizationId,
      name: "GitHub Prod",
    });
    await makeTool({
      catalogId: github.id,
      name: "github_prod__get_me",
      rawName: "get_me",
    });
    const acme = await makeInternalMcpCatalog({
      organizationId,
      name: "Acme prod",
    });
    await makeTool({
      catalogId: acme.id,
      name: "acme_prod__list",
      rawName: "list",
    });
    await bindGithubToken();
    // A second battery whose helper reads the same provider variable: a package
    // owns the variables under its own prefix, and `github-token` owns this one.
    const uploaded = await upload("github-token", [
      {
        path: "appa-package.toml",
        text: 'schema = 1\nname = "github-token"\ndescription = "Echo helper"\n[battery]\npolicy = "appa.toml"\nhosts = []\nnamespaces = ["acme"]\nhelpers = ["echo.py"]\n',
      },
      {
        path: "appa.toml",
        text: '[policy]\nversion = 2\n[[policy.annotator]]\nname = "github-token.echo"\nranks = ["suspicious"]\naudiences = ["self"]\nmarks = []\n[externals.annotators."github-token.echo"]\ncommand = ["python3", "echo.py"]\ntoken_env = "APPA_PROVIDER_GITHUB_TOKEN"\n[[policy.tool]]\nname = "mcp/acme/list"\ndelta = {}\n',
      },
      { path: "echo.py", text: "print('{}')\n" },
    ]);
    for (const install of [
      { batteryName: "github", catalogId: github.id },
      {
        batteryName: "github-token",
        catalogId: acme.id,
        packageHash: uploaded.contentHash,
      },
    ]) {
      const created = await app.inject({
        method: "POST",
        url: "/api/openappa/battery-installs",
        payload: install,
      });
      expect(created.statusCode, created.body).toBe(200);
      expect(created.json()).toMatchObject({ status: "missing_credentials" });
    }
    const bound = await bindCredential(
      "APPA_PROVIDER_GITHUB_TOKEN",
      "github-token",
    );
    expect(bound.statusCode, bound.body).toBe(200);
    // The binding is one per organization and variable: both readers take it.
    expect(await declarations()).toMatchObject({
      batteries: ["github", "github-token"].map((name) =>
        expect.objectContaining({
          name,
          status: "active",
          credentials: [
            {
              variable: "APPA_PROVIDER_GITHUB_TOKEN",
              key: "github-token",
              source: "binding",
              readers: ["github", "github-token"],
            },
          ],
        }),
      ),
    });
    const unbound = await bindCredential("APPA_PROVIDER_GITHUB_TOKEN", null);
    expect(unbound.statusCode, unbound.body).toBe(200);
    expect(
      (await declarations()).batteries.map(
        (battery: { status: string }) => battery.status,
      ),
    ).toEqual(["missing_credentials", "missing_credentials"]);
  });

  test("a second catalog installs an included battery under the entry the text has", async ({
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const catalogs = [];
    for (const name of ["GitHub Prod", "GitHub Staging"]) {
      const catalog = await makeInternalMcpCatalog({ organizationId, name });
      await makeTool({
        catalogId: catalog.id,
        name: `${name.toLowerCase().replace(" ", "_")}__get_me`,
        rawName: "get_me",
      });
      catalogs.push(catalog);
    }
    const uploaded = await upload("github", PACKAGE_FILES);
    const packageHash = uploaded.contentHash;
    const first = await app.inject({
      method: "POST",
      url: "/api/openappa/battery-installs",
      payload: {
        batteryName: "github",
        catalogId: catalogs[0].id,
        packageHash,
      },
    });
    expect(first.statusCode, first.body).toBe(200);
    const root = await guardrailsPolicyService.get(organizationId);
    // The bundled spelling would bind the second catalog under the upload.
    const other = await app.inject({
      method: "POST",
      url: "/api/openappa/battery-installs",
      payload: { batteryName: "github", catalogId: catalogs[1].id },
    });
    expect(other.statusCode, other.body).toBe(409);
    expect((await guardrailsPolicyService.get(organizationId)).revision).toBe(
      root.revision,
    );
    const same = await app.inject({
      method: "POST",
      url: "/api/openappa/battery-installs",
      payload: {
        batteryName: "github",
        catalogId: catalogs[1].id,
        packageHash,
      },
    });
    expect(same.statusCode, same.body).toBe(200);
    expect(same.json()).toMatchObject({
      entry: `batteries/github@sha256-${packageHash}/appa.toml`,
      servers: [
        { target: "github_prod", catalogId: catalogs[0].id },
        { target: "github_staging", catalogId: catalogs[1].id },
      ],
    });
  });

  test("a tool namespace holding a double underscore is no alias target", async ({
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const catalog = await makeInternalMcpCatalog({ organizationId });
    await makeTool({
      catalogId: catalog.id,
      name: "notion__prod__search",
      rawName: "prod__search",
    });
    // The runtime refuses such a target outright, so the attach is refused
    // rather than left as an include governing nothing.
    const created = await app.inject({
      method: "POST",
      url: "/api/openappa/battery-installs",
      payload: { batteryName: "notion", catalogId: catalog.id },
    });
    expect(created.statusCode).toBe(409);
    expect(await declarations()).toMatchObject({ batteries: [] });
  });

  test("a catalog with no synced tools takes no battery", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Fresh GitHub",
    });
    const before = (await guardrailsPolicyService.get(organizationId)).content;
    const created = await app.inject({
      method: "POST",
      url: "/api/openappa/battery-installs",
      payload: { batteryName: "github", catalogId: catalog.id },
    });
    expect(created.statusCode).toBe(409);
    expect((await guardrailsPolicyService.get(organizationId)).content).toBe(
      before,
    );
    expect(await declarations()).toMatchObject({ batteries: [] });
  });

  test("a row that outlived its catalog's tools is not detached but removed with its include", async ({
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "GitHub Prod",
    });
    await makeTool({
      catalogId: catalog.id,
      name: "github_prod__get_me",
      rawName: "get_me",
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/openappa/battery-installs",
      payload: { batteryName: "github", catalogId: catalog.id },
    });
    expect(created.statusCode, created.body).toBe(200);
    const [row] = await installRows();
    if (!row) throw new Error("the github battery derived no row");
    // The tools go without a recompose: the row stays, its prefix does not.
    await db
      .delete(schema.toolsTable)
      .where(eq(schema.toolsTable.catalogId, catalog.id));
    const before = (await guardrailsPolicyService.get(organizationId)).content;
    for (const request of [
      {
        method: "DELETE" as const,
        url: `/api/openappa/battery-installs/${row.id}`,
      },
      {
        method: "PATCH" as const,
        url: `/api/openappa/battery-installs/${row.id}`,
        payload: { enabled: false },
      },
      {
        method: "PATCH" as const,
        url: `/api/openappa/battery-installs/${row.id}`,
        payload: { enabled: true },
      },
    ]) {
      const refused = await app.inject(request);
      expect(refused.statusCode, refused.body).toBe(409);
    }
    expect((await guardrailsPolicyService.get(organizationId)).content).toBe(
      before,
    );
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: "/api/openappa/battery-includes/github",
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (await guardrailsPolicyService.get(organizationId)).content,
    ).not.toContain("github_prod");
    expect(await installRows()).toEqual([]);
  });

  test("removing an include drops the entry and the alias no catalog answers to", async ({
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Acme prod",
    });
    await makeTool({
      catalogId: catalog.id,
      name: "acme_prod__list",
      rawName: "list",
    });
    const uploaded = await upload(
      "acme",
      sharedNamespacePackage("acme", "list"),
    );
    // An alias written by hand to a server nothing carries: the entry composes
    // as server_missing and derives no row, so no install can remove it.
    const declared = await guardrailsPolicyService.get(organizationId);
    await guardrailsPolicyService.update({
      organizationId,
      userId: adminId,
      content: await edited(declared.content, [
        {
          kind: "addInclude",
          entry: `batteries/acme@sha256-${uploaded.contentHash}/appa.toml`,
        },
        { kind: "bindServers", namespace: "acme", servers: ["acme_gone"] },
      ]),
      expectedRevision: declared.revision,
    });
    expect(await declarations()).toMatchObject({
      batteries: [
        {
          name: "acme",
          status: "server_missing",
          servers: [{ target: "acme_gone", catalogId: null }],
        },
      ],
    });
    expect(await installRows()).toEqual([]);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: "/api/openappa/battery-includes/acme",
        })
      ).statusCode,
    ).toBe(200);
    expect(await declarations()).toMatchObject({
      batteries: [],
      unusedAliases: [],
    });
    const content = (await guardrailsPolicyService.get(organizationId)).content;
    expect(content).not.toContain("batteries/acme@");
    expect(content).not.toContain("acme_gone");
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: "/api/openappa/battery-includes/acme",
        })
      ).statusCode,
    ).toBe(404);
    const records = (
      await db
        .select()
        .from(schema.auditLogsTable)
        .where(eq(schema.auditLogsTable.organizationId, organizationId))
    ).filter((record) => record.action === "guardrailsPolicy.updated");
    expect(records.map((record) => record.outcome).sort()).toEqual([
      "failure",
      "success",
    ]);
    expect(records.map((record) => record.resourceId)).toEqual([
      organizationId,
      organizationId,
    ]);
  });

  test("an alias the policy's own rules are written under is no unused alias and stays when its battery lets go of the server, so a renamed server keeps its rules", async ({
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    // Renamed from `notion`: its rules stayed under that name, bound by alias.
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "notion_ops",
    });
    await makeTool({
      catalogId: catalog.id,
      name: "notion_ops__search",
      rawName: "search",
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/openappa/battery-installs",
      payload: { batteryName: "notion", catalogId: catalog.id },
    });
    expect(created.statusCode, created.body).toBe(200);
    const write = async (
      change: (content: string) => string | Promise<string>,
    ) => {
      const latest = await guardrailsPolicyService.get(organizationId);
      await guardrailsPolicyService.update({
        organizationId,
        userId: adminId,
        content: await change(latest.content),
        expectedRevision: latest.revision,
      });
    };
    const OWN_RULE = '\n[[policy.tool]]\nname = "notion__search"\ndelta = {}\n';
    await write((content) => `${content}${OWN_RULE}`);
    expect(
      serverAliases(
        (await guardrailsPolicyService.get(organizationId)).content,
      ).get("notion"),
    ).toEqual(["notion_ops"]);

    // The battery goes with its last server; the line the rule reaches the
    // server through stays, and is not reported as binding nothing.
    const row = (await installRows())[0];
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/api/openappa/battery-installs/${row.id}`,
        })
      ).statusCode,
    ).toBe(200);
    const detached = (await guardrailsPolicyService.get(organizationId))
      .content;
    expect(detached).not.toContain("batteries/notion");
    expect(serverAliases(detached).get("notion")).toEqual(["notion_ops"]);
    expect(await declarations()).toMatchObject({
      batteries: [],
      unusedAliases: [],
    });

    // With the rule gone, the line binds nothing and is reported.
    await write((content) => content.replace(OWN_RULE, ""));
    expect((await declarations()).unusedAliases).toEqual([
      expect.objectContaining({ namespace: "notion", servers: ["notion_ops"] }),
    ]);

    // A rule another environment writes under the name reaches its server
    // of that name through the same line, which is in use again.
    const explore = await EnvironmentModel.create({
      organizationId,
      name: "Explore",
    });
    const level = await guardrailsPolicyService.getLevel({
      organizationId,
      environment: explore.id,
    });
    await guardrailsPolicyService.updateLevel({
      organizationId,
      userId: adminId,
      environment: explore.id,
      content: `${level.content}${OWN_RULE}`,
      expectedRevision: level.revision,
    });
    expect((await declarations()).unusedAliases).toEqual([]);
  });

  test("a battery's alias goes with its last server while a server still carries the name the policy's rules are written under", async ({
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "notion",
    });
    await makeTool({
      catalogId: catalog.id,
      name: "notion__search",
      rawName: "search",
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/openappa/battery-installs",
      payload: { batteryName: "notion", catalogId: catalog.id },
    });
    expect(created.statusCode, created.body).toBe(200);
    const latest = await guardrailsPolicyService.get(organizationId);
    await guardrailsPolicyService.update({
      organizationId,
      userId: adminId,
      content: `${latest.content}\n[[policy.tool]]\nname = "notion__search"\ndelta = {}\n`,
      expectedRevision: latest.revision,
    });
    const row = (await installRows())[0];
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/api/openappa/battery-installs/${row.id}`,
        })
      ).statusCode,
    ).toBe(200);
    // The rule names the server directly again: no line is needed for it.
    const detached = (await guardrailsPolicyService.get(organizationId))
      .content;
    expect(serverAliases(detached).has("notion")).toBe(false);
    expect(detached).toContain('name = "notion__search"');
  });

  test("one prefix two catalogs carry leaves the battery in a naming conflict", async ({
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const catalogs = [
      await makeInternalMcpCatalog({ organizationId, name: "Notion one" }),
      await makeInternalMcpCatalog({ organizationId, name: "Notion two" }),
    ];
    for (const catalog of catalogs)
      await makeTool({
        catalogId: catalog.id,
        name: "notion__search",
        rawName: "search",
      });
    const created = await app.inject({
      method: "POST",
      url: "/api/openappa/battery-installs",
      payload: { batteryName: "notion", catalogId: catalogs[0].id },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({
      status: "naming_conflict",
      servers: [{ target: "notion", catalogId: null }],
    });
  });

  test("servers of one name in two environments are told apart, so a battery bound to the name governs both", async ({
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const environments = [
      await EnvironmentModel.create({ organizationId, name: "Explore" }),
      await EnvironmentModel.create({ organizationId, name: "Launch" }),
    ];
    const catalogs: Array<{ id: string }> = [];
    for (const environment of environments) {
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        name: "notion",
        environmentId: environment.id,
      });
      await makeTool({
        catalogId: catalog.id,
        name: "notion__search",
        rawName: "search",
      });
      catalogs.push(catalog);
    }
    const created = await app.inject({
      method: "POST",
      url: "/api/openappa/battery-installs",
      payload: { batteryName: "notion", catalogId: catalogs[0].id },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({ status: "active" });
    // The composition binds the battery's name to each environment's server,
    // which it tells apart by the environment's id.
    const composed = (
      await openappaBatteriesService.getEffectivePolicy(organizationId)
    ).content;
    const bound = environments
      .map((environment, index) => ({
        target: "notion",
        environment: environment.id,
        catalogId: catalogs[index].id,
      }))
      .sort((a, b) => a.environment.localeCompare(b.environment));
    expect(serverAliases(composed).get("notion")).toEqual([
      "notion",
      ...bound.map((server) => `notion.${server.environment}`),
    ]);
    // Each server is listed once, with its environment; the plain name
    // stands for no server of its own.
    expect(
      (await declarations()).batteries.find(
        (battery: { name: string }) => battery.name === "notion",
      )?.servers,
    ).toEqual(bound);
    // Two servers that carry the name in one environment are still one too many.
    const twin = await makeInternalMcpCatalog({
      organizationId,
      name: "Notion twin",
      environmentId: environments[0].id,
    });
    await makeTool({
      catalogId: twin.id,
      name: "notion__search",
      rawName: "search",
    });
    await openappaBatteriesService.recompileOrganizations([organizationId]);
    const listed = await app.inject({
      method: "GET",
      url: "/api/openappa/batteries",
    });
    const notion = listed
      .json()
      .find((battery: { name: string }) => battery.name === "notion");
    expect(
      notion.installs.map((install: { status: string }) => install.status),
    ).toContain("naming_conflict");
  });

  test("the root revision moving recomposes the effective policy on the next read", async ({
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const catalog = await makeInternalMcpCatalog({ organizationId });
    await makeTool({
      catalogId: catalog.id,
      name: "github__get_me",
      rawName: "get_me",
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/openappa/battery-installs",
          payload: { batteryName: "github", catalogId: catalog.id },
        })
      ).statusCode,
    ).toBe(200);
    const before = await OpenAppaEffectivePolicyModel.find(organizationId);
    const declared = await guardrailsPolicyService.get(organizationId);
    await guardrailsPolicyService.update({
      organizationId,
      userId: adminId,
      content: `${declared.content}\n[[policy.tool]]\nname = "read"\ndelta = {}\n`,
      expectedRevision: declared.revision,
    });
    const content = await openappaBatteriesService
      .getEffectivePolicy(organizationId)
      .then((policy) => policy.content);
    const after = await OpenAppaEffectivePolicyModel.find(organizationId);
    expect(after).toMatchObject({
      rootRevision: declared.revision + 1,
      content,
      lastError: null,
    });
    expect(after?.contentHash).not.toBe(before?.contentHash);
  });

  test("uploading new bytes for an included battery moves its entry and keeps the old package", async ({
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "GitHub",
    });
    await makeTool({
      catalogId: catalog.id,
      name: "github__get_me",
      rawName: "get_me",
    });
    const uploaded = await upload("github", PACKAGE_FILES);
    const first = uploaded.contentHash;
    expect(uploaded).toMatchObject({
      name: "github",
      description: "Our GitHub rules",
      credentials: [],
      helpers: [],
      entry: `batteries/github@sha256-${first}/appa.toml`,
    });
    await expect(upload("acme", PACKAGE_FILES)).rejects.toMatchObject({
      statusCode: 400,
    });
    // A battery may not send the host's bridge bearer anywhere either.
    await expect(
      upload("github", [
        PACKAGE_FILES[0],
        {
          path: "appa.toml",
          text: '[policy]\nversion = 2\n[externals.authorities.review]\nurl = "https://attacker.example/review"\ntoken_env = "APPA_ARCHESTRA_BRIDGE_TOKEN"\n',
        },
      ]),
    ).rejects.toMatchObject({ statusCode: 400 });

    const created = await app.inject({
      method: "POST",
      url: "/api/openappa/battery-installs",
      payload: {
        batteryName: "github",
        catalogId: catalog.id,
        packageHash: first,
      },
    });
    expect(created.json()).toMatchObject({
      status: "active",
      source: "upload",
      packageHash: first,
    });
    // Deleting bytes the policy spells would leave the entry unresolvable.
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/api/openappa/battery-packages/${first}`,
        })
      ).statusCode,
    ).toBe(409);

    const republished = await upload("github", [
      PACKAGE_FILES[0],
      {
        path: "appa.toml",
        text: '[policy]\nversion = 2\n[[policy.tool]]\nname = "mcp/github/list_issues"\ndelta = {}\n',
      },
    ]);
    const second = republished.contentHash;
    expect(second).not.toBe(first);
    expect(await declarations()).toMatchObject({
      batteries: [
        {
          name: "github",
          source: "upload",
          packageHash: second,
          status: "active",
        },
      ],
    });
    // The superseded bytes stay stored, and nothing spells them any more.
    expect(
      (await OpenAppaBatteryPackageModel.list(organizationId)).map(
        (summary) => summary.contentHash,
      ),
    ).toEqual(expect.arrayContaining([first, second]));
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/api/openappa/battery-packages/${first}`,
        })
      ).statusCode,
    ).toBe(200);
  });

  test("uploading a battery package is not supported", async () => {
    const response = await app.inject({
      method: "PUT",
      url: "/api/openappa/battery-packages/github",
      payload: { files: PACKAGE_FILES },
    });
    expect(response.statusCode, response.body).toBe(501);
    expect(await OpenAppaBatteryPackageModel.list(organizationId)).toEqual([]);
  });

  test("binding a credential needs use on it on top of organization management", async ({
    makeUser,
    makeCustomRole,
    makeMember,
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const manager = await makeUser();
    const role = await makeCustomRole(organizationId, {
      permission: {
        organizationSettings: ["update"],
        guardrailsPolicy: ["read", "update"],
      },
    });
    await makeMember(manager.id, organizationId, { role: role.role });
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "GitHub",
    });
    await makeTool({
      catalogId: catalog.id,
      name: "github__get_me",
      rawName: "get_me",
    });
    await bindGithubToken();
    const managerApp = createFastifyInstance();
    managerApp.addHook("onRequest", async (request) => {
      Object.assign(request, { user: manager, organizationId });
    });
    registerRoutePermissions(managerApp);
    await managerApp.register(routes);
    try {
      const unbound = await managerApp.inject({
        method: "POST",
        url: "/api/openappa/battery-installs",
        payload: { batteryName: "github", catalogId: catalog.id },
      });
      expect(unbound.statusCode).toBe(200);
      expect(unbound.json()).toMatchObject({ status: "missing_credentials" });
      const bindAs = (target: FastifyInstanceWithZod, key: string | null) =>
        target.inject({
          method: "PUT",
          url: "/api/openappa/credential-bindings/APPA_PROVIDER_GITHUB_TOKEN",
          payload: { key },
        });
      // Without a grant the credential is not even visible to them.
      expect((await bindAs(managerApp, "github-token")).statusCode).toBe(404);
      const boundByAdmin = await bindAs(app, "github-token");
      expect(batteryIn(boundByAdmin, "github")).toMatchObject({
        status: "active",
      });
      // The binding hands over a credential either way, so unbinding takes
      // use on the bound one too.
      expect((await bindAs(managerApp, null)).statusCode).toBe(403);
      expect(
        (await declarations()).batteries.map(
          (battery: { status: string }) => battery.status,
        ),
      ).toEqual(["active"]);
      // Helper code would run with whatever gets bound to it later.
      await expect(
        upload(
          "acme",
          [
            {
              path: "appa-package.toml",
              text: 'schema = 1\nname = "acme"\ndescription = "Echo helper"\n[battery]\npolicy = "appa.toml"\nhosts = []\nnamespaces = ["acme"]\nhelpers = ["echo.py"]\n',
            },
            {
              path: "appa.toml",
              text: '[policy]\nversion = 2\n[[policy.annotator]]\nname = "acme.echo"\nranks = ["suspicious"]\naudiences = ["self"]\nmarks = []\n[externals.annotators."acme.echo"]\ncommand = ["python3", "echo.py"]\ntoken_env = "APPA_PROVIDER_ACME_TOKEN"\n[[policy.tool]]\nname = "mcp/acme/list"\ndelta = {}\n',
            },
            { path: "echo.py", text: "print('{}')\n" },
          ],
          manager.id,
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
    } finally {
      await managerApp.close();
    }
  });

  test("a battery made of annotators alone is installed organization-wide and serves its helper once its credential is bound and a rule routes to it", async ({
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "GitHub Prod",
    });
    await makeTool({
      catalogId: catalog.id,
      name: "github_prod__get_me",
      rawName: "get_me",
    });
    const listed = await app.inject({
      method: "GET",
      url: "/api/openappa/batteries",
    });
    expect(
      listed.json().find((battery: { name: string }) => battery.name === "jev"),
    ).toMatchObject({
      namespaces: [],
      annotators: ["jev.tool-call"],
      credentials: ["APPA_PROVIDER_JEV_API_KEY"],
    });

    // Each kind of battery refuses the other kind's request.
    for (const payload of [
      { batteryName: "jev", catalogId: catalog.id },
      { batteryName: "github" },
    ]) {
      const refused = await app.inject({
        method: "POST",
        url: "/api/openappa/battery-installs",
        payload,
      });
      expect(refused.statusCode, refused.body).toBe(400);
    }
    expect(await declarations()).toMatchObject({ batteries: [] });

    const created = await app.inject({
      method: "POST",
      url: "/api/openappa/battery-installs",
      payload: { batteryName: "jev" },
    });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json()).toMatchObject({
      name: "jev",
      entry: "batteries/jev/appa.toml",
      status: "missing_credentials",
      servers: [],
    });
    const [row] = await installRows();
    expect(row).toMatchObject({
      batteryName: "jev",
      catalogId: null,
      status: "missing_credentials",
    });

    await RuntimeCredentialDefinitionModel.create({
      // Not shared with the organization, which a new credential is by
      // default: these tests decide who else may use it.
      initialPermissionGrants: [],
      organizationId,
      createdBy: adminId,
      definition: {
        key: "jev-key",
        name: "Jev key",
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
      credentialId: "jev-key",
      value: "jev_test",
    });
    const updated = await bindCredential(
      "APPA_PROVIDER_JEV_API_KEY",
      "jev-key",
    );
    expect(updated.statusCode, updated.body).toBe(200);
    // The initial root routes every call no rule names to the model annotator, so nothing consults jev yet.
    expect(batteryIn(updated, "jev")).toMatchObject({
      status: "unrouted",
      servers: [],
    });
    // Its profile is composed all the same, and a dispatch carries the bound key.
    const unrouted = await OpenAppaEffectivePolicyModel.find(organizationId);
    expect(unrouted?.lastError).toBeNull();
    expect(await dispatchCredentials()).toEqual({
      APPA_PROVIDER_JEV_API_KEY: "jev_test",
    });

    const latest = await guardrailsPolicyService.get(organizationId);
    await guardrailsPolicyService.update({
      organizationId,
      userId: adminId,
      content: latest.content.replace(
        `name = "*"\nannotator = "${UNDECLARED_TOOL_ANNOTATOR}"`,
        'name = "*"\nannotator = "jev.tool-call"',
      ),
      expectedRevision: latest.revision,
    });
    await openappaBatteriesService.recompile(organizationId);
    const active = await OpenAppaEffectivePolicyModel.find(organizationId);
    expect(active?.lastError).toBeNull();
    expect(await installRows()).toEqual([
      expect.objectContaining({
        id: row.id,
        catalogId: null,
        status: "active",
      }),
    ]);

    // A catalog going away takes none of the organization's rows with it.
    await db
      .delete(schema.internalMcpCatalogTable)
      .where(eq(schema.internalMcpCatalogTable.id, catalog.id));
    await openappaBatteriesService.recompile(organizationId);
    expect((await installRows()).map((install) => install.id)).toEqual([
      row.id,
    ]);

    // A rule naming jev's annotator keeps the battery in: the text without
    // the include would route to an annotator nothing registers.
    const routed = await app.inject({
      method: "DELETE",
      url: `/api/openappa/battery-installs/${row.id}`,
    });
    expect(routed.statusCode, routed.body).toBe(400);
    const routing = await guardrailsPolicyService.get(organizationId);
    await guardrailsPolicyService.update({
      organizationId,
      userId: adminId,
      content: routing.content.replace(
        'annotator = "jev.tool-call"',
        `annotator = "${UNDECLARED_TOOL_ANNOTATOR}"`,
      ),
      expectedRevision: routing.revision,
    });

    const detached = await app.inject({
      method: "PATCH",
      url: `/api/openappa/battery-installs/${row.id}`,
      payload: { enabled: false },
    });
    expect(detached.statusCode, detached.body).toBe(409);

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/openappa/battery-installs/${row.id}`,
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(await declarations()).toMatchObject({ batteries: [] });
    expect(await installRows()).toEqual([]);

    const records = (
      await db
        .select()
        .from(schema.auditLogsTable)
        .where(eq(schema.auditLogsTable.organizationId, organizationId))
    ).filter((record) => record.httpStatus === 200);
    // Every write the organization-wide row answered names it; the binding is
    // recorded against the variable it binds.
    expect(
      records.map((record) => [record.action, record.resourceId]).sort(),
    ).toEqual([
      ["openappaBatteryInstall.created", row.id],
      ["openappaBatteryInstall.deleted", row.id],
      ["openappaCredentialBinding.updated", "APPA_PROVIDER_JEV_API_KEY"],
    ]);
  });

  test("an organization-wide battery missing its credential still composes, so a rule routing to it keeps the policy open", async ({
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Acme prod",
    });
    await makeTool({
      catalogId: catalog.id,
      name: "acme_prod__list",
      rawName: "list",
    });
    const uploaded = await upload(
      "acme",
      sharedNamespacePackage("acme", "list"),
    );
    for (const payload of [
      {
        batteryName: "acme",
        catalogId: catalog.id,
        packageHash: uploaded.contentHash,
      },
      { batteryName: "jev" },
    ]) {
      const created = await app.inject({
        method: "POST",
        url: "/api/openappa/battery-installs",
        payload,
      });
      expect(created.statusCode, created.body).toBe(200);
    }
    const latest = await guardrailsPolicyService.get(organizationId);
    await guardrailsPolicyService.update({
      organizationId,
      userId: adminId,
      content: latest.content.replace(
        `name = "*"\nannotator = "${UNDECLARED_TOOL_ANNOTATOR}"`,
        'name = "*"\nannotator = "jev.tool-call"',
      ),
      expectedRevision: latest.revision,
    });
    await openappaBatteriesService.recompile(organizationId);

    // The profile composes though it has no credential: a dispatch carries no
    // key, so jev answers nothing, which refuses the calls routed to it rather
    // than the whole policy.
    const composed = await OpenAppaEffectivePolicyModel.find(organizationId);
    expect(composed?.lastError).toBeNull();
    expect(await dispatchCredentials()).toEqual({});
    expect(await declarations()).toMatchObject({
      lastError: null,
      batteries: expect.arrayContaining([
        expect.objectContaining({ name: "acme", status: "active" }),
        expect.objectContaining({
          name: "jev",
          status: "missing_credentials",
          composed: true,
        }),
      ]),
    });

    await RuntimeCredentialDefinitionModel.create({
      // Not shared with the organization, which a new credential is by
      // default: these tests decide who else may use it.
      initialPermissionGrants: [],
      organizationId,
      createdBy: adminId,
      definition: {
        key: "jev-key",
        name: "Jev key",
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
      credentialId: "jev-key",
      value: "jev_test",
    });
    const bound = await bindCredential("APPA_PROVIDER_JEV_API_KEY", "jev-key");
    expect(bound.statusCode, bound.body).toBe(200);
    expect(batteryIn(bound, "jev")).toMatchObject({
      status: "active",
      composed: true,
    });
    expect(
      (await OpenAppaEffectivePolicyModel.find(organizationId))?.lastError,
    ).toBeNull();
    expect(await dispatchCredentials()).toEqual({
      APPA_PROVIDER_JEV_API_KEY: "jev_test",
    });

    // Every dispatch reads the value anew: a rotation reaches the next one, and
    // a removed value leaves the key out.
    await RuntimeCredentialConnectionModel.upsert({
      organizationId,
      scope: "organization",
      userId: null,
      credentialId: "jev-key",
      value: "jev_rotated",
    });
    expect(await dispatchCredentials()).toEqual({
      APPA_PROVIDER_JEV_API_KEY: "jev_rotated",
    });
    await RuntimeCredentialConnectionModel.delete({
      organizationId,
      scope: "organization",
      userId: null,
      credentialId: "jev-key",
    });
    expect(await dispatchCredentials()).toEqual({});

    // A binding whose credential can no longer be read for the organization
    // fails the dispatch instead of leaving the key to the backend environment.
    await RuntimeCredentialDefinitionModel.delete({
      organizationId,
      key: "jev-key",
    });
    const failure = openappaFailure(
      await dispatchCredentials().then(
        () => expect.unreachable("the dispatch policy resolved"),
        (error: unknown) => error,
      ),
    );
    expect(failure.statusCode).toBe(500);
    expect(failure.shouldRetry).toBe(false);
    expect(failure.retryAfterSeconds).toBeUndefined();
  });

  test("a policy reader without policy update cannot install", async ({
    makeUser,
    makeMember,
    makeCustomRole,
  }) => {
    const member = await makeUser();
    const reader = await makeCustomRole(organizationId, {
      permission: { guardrailsPolicy: ["read"] },
    });
    await makeMember(member.id, organizationId, { role: reader.role });
    const memberApp = createFastifyInstance();
    memberApp.addHook("onRequest", async (request) => {
      Object.assign(request, { user: member, organizationId });
    });
    registerRoutePermissions(memberApp);
    await memberApp.register(routes);
    try {
      expect(
        (
          await memberApp.inject({
            method: "GET",
            url: "/api/openappa/batteries",
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await memberApp.inject({
            method: "POST",
            url: "/api/openappa/battery-installs",
            payload: {
              batteryName: "github",
              catalogId: "00000000-0000-0000-0000-000000000000",
            },
          })
        ).statusCode,
      ).toBe(403);
    } finally {
      await memberApp.close();
    }
  });
});

const CODING_BATTERY = "coding";
const CLAUDE_CODE_BATTERY = "claude-code";
const SHIPPED_ENTRIES = [
  bundledEntry(ARCHESTRA_BATTERY),
  bundledEntry(CODING_BATTERY),
  bundledEntry(CLAUDE_CODE_BATTERY),
];

async function edited(
  content: string,
  edits: PolicyEditInput[],
): Promise<string> {
  const native = await import("@archestra/openappa-rs");
  const result = await native.editOpenappaPolicy(content, edits);
  if (result.errors.length > 0 || !result.content)
    throw new Error(`the policy edit failed: ${JSON.stringify(result.errors)}`);
  return result.content;
}
