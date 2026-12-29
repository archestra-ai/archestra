import { createHash } from "node:crypto";
import { ARCHESTRA_MCP_CATALOG_ID } from "@archestra/shared";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import {
  executeArchestraTool,
  getArchestraMcpTools,
} from "@/archestra-mcp-server";
import { auth as betterAuth } from "@/auth/better-auth";
import { authPlugin } from "@/auth/fastify-plugin/plugin";
import config from "@/config";
import db, { schema } from "@/database";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AuditLogModel from "@/models/audit-log";
import GuardrailsDeploymentModel from "@/models/guardrails-deployment";
import GuardrailsPolicyModel from "@/models/guardrails-policy";
import OpenAppaCredentialBindingModel from "@/models/openappa-credential-binding";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import OpenAppaPolicyTestsModel from "@/models/openappa-policy-tests";
import ToolModel from "@/models/tool";
import { openappaBatteriesService } from "@/openappa/batteries";
import { initialPolicy } from "@/services/guardrails-policy";
import { runAutomaticOpenAppaPolicyTests } from "@/services/openappa-policy-tests";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { registerRoutePermissions } from "@/test/route-permissions";
import { GUARDRAILS_POLICY_MAX_LENGTH } from "@/types/guardrails-policy-proposal";
import routes from "./guardrails-policy.routes";

const content =
  '[policy]\nversion = 2\n[[policy.tool]]\nname = "read"\ndelta = {}\n';
const agent = { id: "test-agent", name: "Test assistant" };

describe("guardrails policy authoring", () => {
  let app: FastifyInstanceWithZod;
  let orgId: string;
  let userId: string;

  beforeEach(
    async ({ makeOrganization, makeUser, makeMember, makeSession }) => {
      config.openappa.enabled = true;
      orgId = (await makeOrganization()).id;
      const user = await makeUser();
      userId = user.id;
      await makeMember(user.id, orgId, { role: "admin" });
      const session = await makeSession(user.id, {
        activeOrganizationId: orgId,
      });
      vi.spyOn(betterAuth.api, "getSession").mockResolvedValue({
        response: { user, session },
        headers: new Headers(),
      } as never);
      app = createFastifyInstance();
      await app.register(authPlugin);
      registerAuditLogHook(app);
      registerRoutePermissions(app);
      await app.register(routes);
    },
  );
  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  test("saves a policy up to the size limit and refuses a larger one", async () => {
    const padded = (length: number) =>
      `${content}# ${"x".repeat(length - content.length - 3)}\n`;
    const atLimit = padded(GUARDRAILS_POLICY_MAX_LENGTH);
    const saved = await app.inject({
      method: "PUT",
      url: "/api/guardrails-policy",
      payload: { content: atLimit, expectedRevision: 0 },
    });
    expect(saved.statusCode, saved.body.slice(0, 500)).toBe(200);
    const refused = await app.inject({
      method: "PUT",
      url: "/api/guardrails-policy",
      payload: {
        content: padded(GUARDRAILS_POLICY_MAX_LENGTH + 1),
        expectedRevision: 1,
      },
    });
    expect(refused.statusCode).toBe(400);
    expect((await GuardrailsPolicyModel.findLatest(orgId))?.content).toBe(
      atLimit,
    );
  });

  test("counts the size limit in bytes, so multibyte text can't pass it", async () => {
    const payload = {
      content: `${content}# ${"é".repeat(GUARDRAILS_POLICY_MAX_LENGTH / 2)}\n`,
      expectedRevision: 0,
    };
    expect(payload.content.length).toBeLessThan(GUARDRAILS_POLICY_MAX_LENGTH);
    const refused = await app.inject({
      method: "PUT",
      url: "/api/guardrails-policy",
      payload,
    });
    expect(refused.statusCode).toBe(400);
    expect(await GuardrailsPolicyModel.findLatest(orgId)).toBeNull();
  });

  test("persists valid text, detects stale edits, and records the revision in the audit trail", async () => {
    const response = await app.inject({
      method: "PUT",
      url: "/api/guardrails-policy",
      payload: { content, expectedRevision: 0 },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      content,
      revision: 1,
      updatedBy: userId,
    });
    const loaded = await app.inject({
      method: "GET",
      url: "/api/guardrails-policy",
    });
    expect(loaded.json()).toMatchObject({ content, revision: 1 });
    const conflict = await app.inject({
      method: "PUT",
      url: "/api/guardrails-policy",
      payload: { content: `${content}# stale\n`, expectedRevision: 0 },
    });
    expect(conflict.statusCode).toBe(409);
    expect((await GuardrailsPolicyModel.findLatest(orgId))?.content).toBe(
      content,
    );
    await vi.waitFor(async () => {
      const rows = await AuditLogModel.findPaginated({
        organizationId: orgId,
        limit: 20,
        offset: 0,
      });
      expect(
        rows.data.some(
          (row) =>
            row.action === "guardrailsPolicy.updated" &&
            row.after?.revision === 1,
        ),
      ).toBe(true);
    });
  });

  test("only one of two concurrent writers can advance the same revision", async () => {
    const responses = await Promise.all(
      [`${content}# first`, `${content}# second`].map((text) =>
        app.inject({
          method: "PUT",
          url: "/api/guardrails-policy",
          payload: { content: text, expectedRevision: 0 },
        }),
      ),
    );
    expect(responses.map((response) => response.statusCode).sort()).toEqual([
      200, 409,
    ]);
    const winner = responses
      .find((response) => response.statusCode === 200)
      ?.json();
    expect(await GuardrailsPolicyModel.findLatest(orgId)).toMatchObject({
      content: winner.content,
      revision: 1,
    });
  });

  test("local policy changes queue validation, while identical saves and rejected edits do not", async () => {
    const localPolicy = content.replace('"read"', '"files__read"');
    await OpenAppaPolicyTestsModel.saveLocal({
      organizationId: orgId,
      files: [
        { path: "read.appa", content: "mcp/files/read {}\nexpect allow\n" },
      ],
      expectedVersion: "empty",
    });
    const jobs = () =>
      db
        .select()
        .from(schema.tasksTable)
        .where(eq(schema.tasksTable.taskType, "openappa_policy_validation"));
    const save = (content: string, expectedRevision: number) =>
      app.inject({
        method: "PUT",
        url: "/api/guardrails-policy",
        payload: { content, expectedRevision },
      });
    expect((await save(localPolicy, 0)).statusCode).toBe(200);
    expect(await jobs()).toHaveLength(1);
    const [first] = await jobs();
    expect((await save(localPolicy, 1)).statusCode).toBe(200);
    expect(await jobs()).toHaveLength(1);
    await runAutomaticOpenAppaPolicyTests(first.payload);
    expect(
      (await OpenAppaPolicyTestsModel.listRuns(orgId))[0].result,
    ).toMatchObject({
      trigger: "policy_change",
      source: "local",
      policyRevision: 2,
      policyHash: first.payload.policyHash,
      files: [{ status: "passed" }],
    });
    expect((await save("[invalid", 2)).statusCode).toBe(400);
    expect(await jobs()).toHaveLength(1);
    const changed = localPolicy.replace(
      "delta = {}",
      'delta = { trust = "suspicious" }',
    );
    const updated = await save(changed, 2);
    expect(updated.statusCode).toBe(200);
    expect(await jobs()).toHaveLength(2);
    expect(
      (await jobs()).some(
        (job) => job.payload.policyHash === updated.json().contentHash,
      ),
    ).toBe(true);
  });

  test("organization policies are stored separately", async ({
    makeOrganization,
  }) => {
    await app.inject({
      method: "PUT",
      url: "/api/guardrails-policy",
      payload: { content, expectedRevision: 0 },
    });
    const other = await makeOrganization();
    expect(await GuardrailsPolicyModel.findLatest(other.id)).toBeNull();
  });

  test("an explicit max_body_bytes is saved and validated without a no-effect warning", async () => {
    const stated = `${content}[externals]\nmax_body_bytes = 65536\n`;
    const validated = await app.inject({
      method: "POST",
      url: "/api/guardrails-policy/validate",
      payload: { content: stated },
    });
    expect(validated.json()).toMatchObject({
      valid: true,
      errors: [],
      warnings: [],
    });
    const saved = await app.inject({
      method: "PUT",
      url: "/api/guardrails-policy",
      payload: { content: stated, expectedRevision: 0 },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect((await GuardrailsPolicyModel.findLatest(orgId))?.content).toContain(
      "max_body_bytes = 65536",
    );
    const plain = await app.inject({
      method: "POST",
      url: "/api/guardrails-policy/validate",
      payload: { content },
    });
    expect(plain.json()).toMatchObject({
      valid: true,
      errors: [],
      warnings: [],
    });
    for (const invalid of [
      `${content}[externals]\nmax_body_bytes = 0\n`,
      `${content}[externals]\nmax_body_bytes = -1\n`,
      `${content}[externals]\nmax_body_bytes = "65536"\n`,
    ]) {
      const check = await app.inject({
        method: "POST",
        url: "/api/guardrails-policy/validate",
        payload: { content: invalid },
      });
      expect(check.json().valid, invalid).toBe(false);
      expect(JSON.stringify(check.json().errors), invalid).toContain(
        "max_body_bytes",
      );
      const refused = await app.inject({
        method: "PUT",
        url: "/api/guardrails-policy",
        payload: { content: invalid, expectedRevision: 1 },
      });
      expect(refused.statusCode, invalid).toBe(400);
    }
    expect((await GuardrailsPolicyModel.findLatest(orgId))?.revision).toBe(1);
    expect((await GuardrailsPolicyModel.findLatest(orgId))?.content).toContain(
      "max_body_bytes = 65536",
    );
  });

  test("refuses a policy that declares an approver under a name Archestra reserves", async () => {
    for (const name of ["archestra-observe", "archestra-person-approval-x"]) {
      const reserved = `${content}[[policy.authority]]\nname = "${name}"\n[policy.authority.permits]\nattention = ["*"]\n[externals.authorities.${name}]\nbuiltin = "approve"\n`;
      const validation = await app.inject({
        method: "POST",
        url: "/api/guardrails-policy/validate",
        payload: { content: reserved },
      });
      expect(validation.json().valid, name).toBe(false);
      const save = await app.inject({
        method: "PUT",
        url: "/api/guardrails-policy",
        payload: { content: reserved, expectedRevision: 0 },
      });
      expect(save.statusCode, name).toBe(400);
    }
    expect(await GuardrailsPolicyModel.findLatest(orgId)).toBeNull();
  });

  test("a policy whose approvers would pass the planner cap saves, and warns that those sessions follow Enforce", async () => {
    const gated = (cap: number) =>
      `[policy]\nversion = 2\n[policy.limits]\nplanner_cap = ${cap}\n[[policy.tool]]\nname = "read"\ndelta = {}\nrequires = { attention = ["review"] }\n[[policy.authority]]\nname = "human-approval"\n[policy.authority.permits]\nattention = ["*"]\n[externals.authorities.human-approval]\nbuiltin = "hitl"\n`;
    const validate = async (text: string) =>
      (
        await app.inject({
          method: "POST",
          url: "/api/guardrails-policy/validate",
          payload: { content: text },
        })
      ).json();
    expect(await validate(gated(2))).toMatchObject({
      valid: true,
      warnings: [],
    });
    const capped = await validate(gated(1));
    expect(capped.valid).toBe(true);
    expect(capped.warnings).toHaveLength(2);
  });

  test("validation warns when an enforced tool withholds a mark other tools require", async () => {
    const shared = (other: string) =>
      `[policy]\nversion = 2\n[[policy.tool]]\nname = "export"\ntags = ["enforced"]\ndelta = {}\nrequires = { attention = ["pii"] }\n[[policy.tool]]\nname = "share"\ndelta = {}\nrequires = { attention = ["${other}"] }\n`;
    const validate = async (text: string) =>
      (
        await app.inject({
          method: "POST",
          url: "/api/guardrails-policy/validate",
          payload: { content: text },
        })
      ).json();
    const withheld = await validate(shared("pii"));
    expect(withheld.valid).toBe(true);
    expect(withheld.warnings).toHaveLength(1);
    expect(await validate(shared("review"))).toMatchObject({
      valid: true,
      warnings: [],
    });
  });

  test("rejects invalid contracts and container access without replacing a saved policy", async () => {
    await app.inject({
      method: "PUT",
      url: "/api/guardrails-policy",
      payload: { content, expectedRevision: 0 },
    });
    for (const invalid of [
      "[policy]\nversion = 999",
      `${content}[externals.annotators.x]\ncommand = ["sh"]`,
      `include = ["/secret"]\n${content}`,
      // The host keeps its helper-bridge bearer to itself.
      `${content}[externals.authorities.review]\nurl = "http://127.0.0.1:9000/api/openappa/helpers/x/y"\ntoken_env = "APPA_ARCHESTRA_BRIDGE_TOKEN"\n`,
      // A glob over one server's tools composes as text but the runtime
      // refuses to open it; once enabled, every proxied request would fail.
      `${content}[[policy.tool]]\nname = "grain__*"\ndelta = {}\n`,
    ]) {
      const validation = await app.inject({
        method: "POST",
        url: "/api/guardrails-policy/validate",
        payload: { content: invalid },
      });
      expect(validation.json().valid).toBe(false);
      const save = await app.inject({
        method: "PUT",
        url: "/api/guardrails-policy",
        payload: { content: invalid, expectedRevision: 1 },
      });
      expect(save.statusCode).toBe(400);
    }
    expect((await GuardrailsPolicyModel.findLatest(orgId))?.revision).toBe(1);
  });

  test("the agent edits the same policy and respects revision conflicts", async () => {
    const context = {
      organizationId: orgId,
      userId,
      agent: { id: "test-agent", name: "Test assistant" },
    };
    const saved = await executeArchestraTool(
      "archestra__update_guardrails_policy",
      { content, expectedRevision: 0 },
      context,
    );
    expect(saved.isError).not.toBe(true);
    const loaded = await app.inject({
      method: "GET",
      url: "/api/guardrails-policy",
    });
    expect(loaded.json()).toMatchObject({ content, revision: 1 });
    await vi.waitFor(async () => {
      const rows = await AuditLogModel.findPaginated({
        organizationId: orgId,
        limit: 20,
        offset: 0,
      });
      expect(
        rows.data.some(
          (row) =>
            row.action === "guardrailsPolicy.updated" &&
            row.after?.revision === 1,
        ),
      ).toBe(true);
    });
    await expect(
      executeArchestraTool(
        "archestra__update_guardrails_policy",
        { content, expectedRevision: 0 },
        context,
      ),
    ).resolves.toMatchObject({
      isError: true,
      content: [
        {
          type: "text",
          text: "Error: The policy changed. Read it again before proposing changes.",
        },
      ],
    });
  });

  test("an unchanged unsaved starter previews without writing and publishes once with enforcement", async () => {
    await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
    await GuardrailsDeploymentModel.setEnabled(false);
    const context = { organizationId: orgId, userId, agent };
    const draft = { content: initialPolicy(), expectedRevision: 0 };
    const preview = await executeArchestraTool(
      "archestra__preview_guardrails_policy_change",
      draft,
      context,
    );
    expect(preview.structuredContent).toMatchObject({
      valid: true,
      before: draft.content,
      after: draft.content,
      turnsOnEnforcement: true,
    });
    expect(await GuardrailsPolicyModel.findLatest(orgId)).toBeNull();
    expect(await GuardrailsDeploymentModel.isEnabled()).toBe(false);
    const saved = await executeArchestraTool(
      "archestra__update_guardrails_policy",
      draft,
      context,
    );
    expect(saved.structuredContent).toMatchObject({
      revision: 1,
      after: draft.content,
      enforcement: { enabled: true, turnedOn: true },
      effective: { error: null },
    });
    expect(await GuardrailsPolicyModel.findLatest(orgId)).toMatchObject({
      revision: 1,
      content: draft.content,
    });
    await expect(
      executeArchestraTool(
        "archestra__update_guardrails_policy",
        draft,
        context,
      ),
    ).resolves.toMatchObject({
      isError: true,
      content: [
        {
          type: "text",
          text: expect.stringContaining("The policy changed. Read it again"),
        },
      ],
    });
    await expect(
      executeArchestraTool(
        "archestra__update_guardrails_policy",
        { ...draft, expectedRevision: 1 },
        context,
      ),
    ).resolves.toMatchObject({
      isError: true,
      content: [
        {
          type: "text",
          text: expect.stringContaining("The proposed policy has no changes"),
        },
      ],
    });
    expect((await GuardrailsPolicyModel.findLatest(orgId))?.revision).toBe(1);
  });

  test("an administrator's first saved policy turns enforcement on, later saves leave it alone", async () => {
    await GuardrailsDeploymentModel.setEnabled(false);
    const context = { organizationId: orgId, userId, agent };
    const preview = await executeArchestraTool(
      "archestra__preview_guardrails_policy_change",
      { content, expectedRevision: 0 },
      context,
    );
    expect(preview.structuredContent?.turnsOnEnforcement).toBe(true);

    const first = await executeArchestraTool(
      "archestra__update_guardrails_policy",
      { content, expectedRevision: 0 },
      context,
    );
    expect(first.structuredContent?.enforcement).toEqual({
      enabled: true,
      turnedOn: true,
    });
    const rows = await AuditLogModel.findPaginated({
      organizationId: orgId,
      limit: 20,
      offset: 0,
    });
    expect(
      rows.data.some(
        (row) =>
          row.action === "organization.guardrails_settings_updated" &&
          row.actorId === userId &&
          row.after?.enabled === true,
      ),
    ).toBe(true);

    const later = await executeArchestraTool(
      "archestra__update_guardrails_policy",
      { content: `${content}# later\n`, expectedRevision: 1 },
      context,
    );
    expect(later.structuredContent?.enforcement).toEqual({
      enabled: true,
      turnedOn: false,
    });
  });

  test("readback recovers a lost publication response without another revision and reports disabled enforcement separately", async () => {
    const context = { organizationId: orgId, userId, agent };
    await GuardrailsDeploymentModel.setEnabled(false);
    // The client loses this response; recovery uses only the read tool.
    await executeArchestraTool(
      "archestra__update_guardrails_policy",
      { content, expectedRevision: 0 },
      context,
    );
    const recovered = await executeArchestraTool(
      "archestra__get_guardrails_policy",
      {},
      context,
    );
    expect(recovered.structuredContent).toMatchObject({
      content,
      revision: 1,
      effective: { error: null },
      enforcement: { enabled: true, active: true, featureEnabled: true },
    });
    expect((await GuardrailsPolicyModel.findLatest(orgId))?.revision).toBe(1);
    // A healthy saved composition must never stand in for the deployment switch.
    await GuardrailsDeploymentModel.setEnabled(false);
    const off = await executeArchestraTool(
      "archestra__get_guardrails_policy",
      {},
      context,
    );
    expect(off.structuredContent).toMatchObject({
      content,
      revision: 1,
      effective: { error: null },
      enforcement: { enabled: false, active: false },
    });
  });

  test("the policy read links to GitHub sync setup only while no sync delivers the policy", async () => {
    const context = { organizationId: orgId, userId, agent };
    const read = async () =>
      (
        await executeArchestraTool(
          "archestra__get_guardrails_policy",
          {},
          context,
        )
      ).structuredContent?.delivery;
    expect(await read()).toEqual({
      mode: "revision",
      githubSyncSetupUrl: `${config.frontendBaseUrl}/settings/guardrails?setup=github-sync`,
    });
    await OpenAppaGithubSyncModel.save(orgId, {
      repo: "example/policies",
      ref: null,
      path: "appa.toml",
      interval: "1h",
      githubPatId: null,
      githubAppConfigId: null,
    });
    expect(await read()).toEqual({
      mode: "pull_request",
      repo: "example/policies",
      path: "appa.toml",
      githubAppReady: false,
    });
  });

  test("a non-administrator's first saved policy leaves enforcement off and says why", async ({
    makeUser,
    makeCustomRole,
    makeMember,
  }) => {
    const author = await makeUser();
    const role = await makeCustomRole(orgId, {
      permission: { guardrailsPolicy: ["read", "update"] },
    });
    await makeMember(author.id, orgId, { role: role.role });
    await GuardrailsDeploymentModel.setEnabled(false);
    const saved = await executeArchestraTool(
      "archestra__update_guardrails_policy",
      { content, expectedRevision: 0 },
      { organizationId: orgId, userId: author.id, agent },
    );
    expect(saved.structuredContent?.enforcement).toMatchObject({
      enabled: false,
      turnedOn: false,
      reason: expect.stringContaining("administrator"),
    });
    expect(await GuardrailsDeploymentModel.isEnabled()).toBe(false);
  });

  test("a custom role that can flip the enforcement switch turns it on with its first saved policy", async ({
    makeUser,
    makeCustomRole,
    makeMember,
  }) => {
    const author = await makeUser();
    const role = await makeCustomRole(orgId, {
      permission: {
        guardrailsPolicy: ["read", "update"],
        organizationSettings: ["read", "update"],
      },
    });
    await makeMember(author.id, orgId, { role: role.role });
    await GuardrailsDeploymentModel.setEnabled(false);
    const saved = await executeArchestraTool(
      "archestra__update_guardrails_policy",
      { content, expectedRevision: 0 },
      { organizationId: orgId, userId: author.id, agent },
    );
    expect(saved.structuredContent?.enforcement).toMatchObject({
      enabled: true,
      turnedOn: true,
    });
    expect(await GuardrailsDeploymentModel.isEnabled()).toBe(true);
  });

  test("a [credentials] line is refused on every path, whoever writes it", async () => {
    const declared = `include = ["batteries/github/appa.toml"]\n\n${content}`;
    const lined = `${declared}\n[credentials]\nAPPA_PROVIDER_GITHUB_TOKEN = "github-token"\n`;
    const included = await app.inject({
      method: "PUT",
      url: "/api/guardrails-policy",
      payload: { content: declared, expectedRevision: 0 },
    });
    expect(included.statusCode, included.body).toBe(200);
    // An administrator who could hand the credential over is refused as well:
    // keys are set with bindings only.
    const saved = await app.inject({
      method: "PUT",
      url: "/api/guardrails-policy",
      payload: { content: lined, expectedRevision: 1 },
    });
    expect(saved.statusCode).toBe(400);
    expect(saved.body).toContain(
      "remove APPA_PROVIDER_GITHUB_TOKEN from the policy text and bind it with bind_guardrails_credential",
    );
    const validated = await executeArchestraTool(
      "archestra__validate_guardrails_policy",
      { content: lined },
      { organizationId: orgId, userId, agent },
    );
    expect(validated.structuredContent).toMatchObject({ valid: false });
    expect(JSON.stringify(validated.content)).toContain(
      "Credentials are set only outside the policy text for now",
    );
    expect((await GuardrailsPolicyModel.findLatest(orgId))?.revision).toBe(1);
  });

  test("including a battery that reads a stored binding grants it and needs credential update", async ({
    makeUser,
    makeCustomRole,
    makeMember,
    makeSession,
  }) => {
    await OpenAppaCredentialBindingModel.upsert({
      organizationId: orgId,
      variable: "APPA_PROVIDER_GITHUB_TOKEN",
      credentialKey: "github-token",
      updatedBy: userId,
    });
    const author = await makeUser();
    const role = await makeCustomRole(orgId, {
      permission: { guardrailsPolicy: ["read", "update"] },
    });
    await makeMember(author.id, orgId, { role: role.role });
    const authorSession = await makeSession(author.id, {
      activeOrganizationId: orgId,
    });
    const actAs = (user: typeof author, session: typeof authorSession) =>
      vi.mocked(betterAuth.api.getSession).mockResolvedValue({
        response: { user, session },
        headers: new Headers(),
      } as never);
    const declared = `include = ["batteries/github/appa.toml"]\n\n${content}`;
    const put = (body: string, expectedRevision: number) =>
      app.inject({
        method: "PUT",
        url: "/api/guardrails-policy",
        payload: { content: body, expectedRevision },
      });

    actAs(author, authorSession);
    expect((await put(declared, 0)).statusCode).toBe(403);
    expect(await GuardrailsPolicyModel.findLatest(orgId)).toBeNull();

    const binder = await makeUser();
    await makeMember(binder.id, orgId, { role: "admin" });
    actAs(
      binder,
      await makeSession(binder.id, { activeOrganizationId: orgId }),
    );
    const included = await put(declared, 0);
    expect(included.statusCode, included.body).toBe(200);
  });

  test("the policy's own externals and profiles take no token_env, even one a binding fills", async () => {
    await OpenAppaCredentialBindingModel.upsert({
      organizationId: orgId,
      variable: "APPA_PROVIDER_GITHUB_TOKEN",
      credentialKey: "github-token",
      updatedBy: userId,
    });
    const declared = `include = ["batteries/github/appa.toml"]\n\n${content}`;
    const put = (body: string, expectedRevision: number) =>
      app.inject({
        method: "PUT",
        url: "/api/guardrails-policy",
        payload: { content: body, expectedRevision },
      });
    expect((await put(declared, 0)).statusCode).toBe(200);
    // The jev profile would send the github battery's bound token to its own
    // endpoint, though the text names no credential.
    const reread = await put(
      `${declared}\n[externals.jev]\ntoken_env = "APPA_PROVIDER_GITHUB_TOKEN"\n`,
      1,
    );
    expect(reread.statusCode).toBe(400);
    expect(reread.body).toContain(
      'remove token_env = \\"APPA_PROVIDER_GITHUB_TOKEN\\"',
    );
    expect((await GuardrailsPolicyModel.findLatest(orgId))?.revision).toBe(1);
  });

  test("an entry spelling bytes nobody stored is refused when it is added and unavailable when it stays", async () => {
    const unknown = `include = ["batteries/acme@sha256-${"a".repeat(64)}/appa.toml"]\n\n${content}`;
    const added = await app.inject({
      method: "PUT",
      url: "/api/guardrails-policy",
      payload: { content: unknown, expectedRevision: 0 },
    });
    expect(added.statusCode).toBe(400);
    // The same entry in text that is already the latest revision is the
    // author's problem to fix, not a reason to refuse every later edit.
    await GuardrailsPolicyModel.save({
      organizationId: orgId,
      updatedBy: userId,
      content: unknown,
      contentHash: createHash("sha256").update(unknown).digest("hex"),
      expectedRevision: 0,
    });
    const kept = await app.inject({
      method: "PUT",
      url: "/api/guardrails-policy",
      payload: { content: `${unknown}# a later edit\n`, expectedRevision: 1 },
    });
    expect(kept.statusCode, kept.body).toBe(200);
    expect(
      await openappaBatteriesService.policyDeclarations(orgId),
    ).toMatchObject({
      batteries: [{ name: "acme", status: "unavailable" }],
    });
    // Valid, but degraded: the check says so instead of answering plain success.
    const validated = await app.inject({
      method: "POST",
      url: "/api/guardrails-policy/validate",
      payload: { content: unknown },
    });
    expect(validated.json()).toMatchObject({ valid: true, errors: [] });
    expect(validated.json().warnings).toHaveLength(1);
    // And the agent is told which battery governs nothing.
    const read = await executeArchestraTool(
      "archestra__get_guardrails_policy",
      {},
      { organizationId: orgId, userId, agent: { id: "a", name: "A" } },
    );
    expect(read.structuredContent).toMatchObject({
      effective: {
        error: null,
        batteries: [{ name: "acme", status: "unavailable" }],
      },
    });
  });

  test("disabled feature hides API and agent tools", async () => {
    config.openappa.enabled = false;
    for (const [method, url, payload] of [
      ["GET", "/api/guardrails-policy", undefined],
      ["PUT", "/api/guardrails-policy", { content, expectedRevision: 0 }],
      ["POST", "/api/guardrails-policy/validate", { content }],
    ] as const) {
      expect((await app.inject({ method, url, payload })).statusCode).toBe(404);
    }
    expect(
      getArchestraMcpTools().filter((tool) =>
        tool.name.includes("guardrails_policy"),
      ),
    ).toEqual([]);
    await expect(
      executeArchestraTool(
        "archestra__update_guardrails_policy",
        { content, expectedRevision: 0 },
        { organizationId: orgId, userId, agent: { id: "a", name: "A" } },
      ),
    ).rejects.toMatchObject({ code: -32601 });
  });

  test("a built-in member can neither read, validate, nor save policies through either API", async ({
    makeUser,
    makeMember,
    makeSession,
  }) => {
    const user = await makeUser();
    await makeMember(user.id, orgId, { role: "member" });
    const session = await makeSession(user.id, { activeOrganizationId: orgId });
    vi.mocked(betterAuth.api.getSession).mockResolvedValue({
      response: { user, session },
      headers: new Headers(),
    } as never);
    for (const [method, url, payload] of [
      ["GET", "/api/guardrails-policy", undefined],
      ["PUT", "/api/guardrails-policy", { content, expectedRevision: 0 }],
      ["POST", "/api/guardrails-policy/validate", { content }],
    ] as const) {
      expect((await app.inject({ method, url, payload })).statusCode).toBe(403);
    }
    const context = {
      organizationId: orgId,
      userId: user.id,
      agent: { id: "a", name: "A" },
    };
    for (const [tool, args, required] of [
      ["archestra__get_guardrails_policy", {}, "guardrailsPolicy:read"],
      [
        "archestra__validate_guardrails_policy",
        { content },
        "guardrailsPolicy:read",
      ],
      [
        "archestra__update_guardrails_policy",
        { content, expectedRevision: 0 },
        "guardrailsPolicy:update",
      ],
    ] as const) {
      const denied = await executeArchestraTool(tool, args, context);
      expect(denied.isError, tool).toBe(true);
      expect(JSON.stringify(denied.content)).toContain(`requires ${required}`);
    }
    expect(await GuardrailsPolicyModel.findLatest(orgId)).toBeNull();
  });
});
