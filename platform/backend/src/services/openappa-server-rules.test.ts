import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { BUILT_IN_AGENT_IDS } from "@archestra/shared";
import { eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import config from "@/config";
import db, { schema } from "@/database";
import logger from "@/logging";
import GithubAppConfigModel from "@/models/github-app-config";
import GuardrailsPolicyModel from "@/models/guardrails-policy";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaEffectivePolicyModel from "@/models/openappa-effective-policy";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import ToolModel from "@/models/tool";
import { openappaBatteriesService } from "@/openappa/batteries";
import { packageContentHash } from "@/openappa/declarations";
import { OPENAPPA_TEMPLATE } from "@/openappa/template.generated";
import { getChatRosterBootstrap } from "@/routes/agent";
import { secretManager } from "@/secrets-manager";
import { createGitlabToken } from "@/services/git-credentials";
import { guardrailsPolicyService } from "@/services/guardrails-policy";
import { githubJson } from "@/services/openappa-github";
import { resolveOpenAppaGithubAccess } from "@/services/openappa-github-access";
import {
  checkDueAppaGithubSyncs,
  configureAppaGithubSync,
  connectAppaGithubRepository,
  createAppaGithubRepository,
  getAppaGithubAppGrants,
  getAppaGithubAppPermissions,
  getAppaGithubSync,
  getAppaSelfService,
  getRepositoryProtection,
  POLICY_CHECK_NAME,
  rulesFileRefusal,
  syncAppaGithubPolicy,
  updateAppaGithubSync,
} from "@/services/openappa-github-sync";
import { expect, test, vi } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { FakeGitlab } from "@/test/fake-gitlab";
import { useMswServer } from "@/test/msw";
import { ApiError } from "@/types";
import {
  ensureSelfServiceInclude,
  followPolicyChangeStatus,
  getServerRules,
  getServerRulesChangeStatus,
  listServerRulesFiles,
  previewServerBatteryChange,
  previewServerRulesChange,
  proposeSelfServiceInclude,
  proposeServerBatteryChange,
  proposeServerRulesChange,
  readServerRulesFile,
  selfServiceIncludeState,
} from "./openappa-server-rules";

const server = useMswServer();
// The real cache, stored in this file's test database: what one replica
// checked, every replica sees.
setupTestCacheManager();
const REPO = "https://api.github.com/repos/example/policies";
/** The template's files beside the policy, as a fresh copy holds them. */
const TEMPLATE_FILES = Object.fromEntries(
  OPENAPPA_TEMPLATE.files
    .filter((file) => file.path !== "appa.toml")
    .map((file) => [file.path, file.content]),
);
const FIRST = "1".repeat(40);
const SECOND = "2".repeat(40);
const TREE = "3".repeat(40);
const THIRD = "7".repeat(40);

const RULES = `[policy]
version = 2

[[policy.tool]]
name = "payments_api__export_ledger"
delta = {}

[externals]
timeout_ms = 2000
max_body_bytes = 65536
`;
/** The policy check's name for the tests' App, from the default template. */
const CHECK = "Check OpenAPPA Guardrails";
const INCLUDING = `include = ["mcp/payments_api.toml"]\n${RULES}`;
const REFUNDS = `[policy]
version = 2

[[policy.tool]]
name = "payments_api__refund_payment"
requires = { trust = "trusted" }
`;
const INVOICES = `${REFUNDS}
[[policy.tool]]
name = "payments_api__get_invoice"
delta = { trust = "suspicious" }
`;

/**
 * A repository whose branch head and files the test moves. `reads` counts
 * each file's reads, and the `mcp` folder lists its files with blob ids.
 */
/** Where the microsoft-learn battery's validation on the Payments API is saved. */
const BATTERY_VALIDATION = "traces/payments_api-microsoft-learn.appa";

function serveRepository(state: {
  head: string;
  files: Record<string, Record<string, string>>;
  reads?: Record<string, number>;
}) {
  const paths = [
    "appa.toml",
    ".github/CODEOWNERS",
    "mcp/payments_api.toml",
    "mcp/helpdesk.toml",
    "mcp/github.toml",
    "mcp/README.toml",
    "teams/support.toml",
    BATTERY_VALIDATION,
    ...Object.keys(TEMPLATE_FILES),
  ];
  // Every commit holds the template's current files beside the policy, so
  // no sync proposes an update to them here.
  const at = (request: Request) => {
    const files =
      state.files[new URL(request.url).searchParams.get("ref") ?? ""];
    return files ? { ...TEMPLATE_FILES, ...files } : undefined;
  };
  server.use(
    http.get(`${REPO}/commits/:ref`, () =>
      HttpResponse.json({ sha: state.head }),
    ),
    http.get(`${REPO}/git/commits/:sha`, ({ params }) =>
      state.files[String(params.sha)]
        ? HttpResponse.json({ sha: params.sha })
        : new Response(null, { status: 404 }),
    ),
    http.get(`${REPO}/contents`, ({ request }) =>
      HttpResponse.json(
        Object.entries(at(request) ?? {})
          .filter(([path]) => !path.includes("/"))
          .map(([path, text]) => ({
            type: "file",
            name: path,
            path,
            sha: createHash("sha1").update(text).digest("hex"),
          })),
      ),
    ),
    // A folder the repository does not have.
    http.get(`${REPO}/contents/docs`, () =>
      HttpResponse.json({ message: "Not Found" }, { status: 404 }),
    ),
    http.get(`${REPO}/contents/.github`, ({ request }) => {
      const listed = Object.entries(at(request) ?? {}).filter(([path]) =>
        path.startsWith(".github/"),
      );
      return listed.length === 0
        ? new HttpResponse(null, { status: 404 })
        : HttpResponse.json(
            listed.map(([path, text]) => ({
              type: "file",
              name: path.slice(".github/".length),
              path,
              sha: createHash("sha1").update(text).digest("hex"),
            })),
          );
    }),
    http.get(`${REPO}/contents/teams`, ({ request }) => {
      const listed = Object.entries(at(request) ?? {}).filter(([path]) =>
        path.startsWith("teams/"),
      );
      return listed.length === 0
        ? new HttpResponse(null, { status: 404 })
        : HttpResponse.json(
            listed.map(([path, text]) => ({
              type: "file",
              name: path.slice("teams/".length),
              path,
              sha: createHash("sha1").update(text).digest("hex"),
            })),
          );
    }),
    http.get(`${REPO}/contents/mcp`, ({ request }) => {
      const listed = Object.entries(at(request) ?? {}).filter(([path]) =>
        path.startsWith("mcp/"),
      );
      return listed.length === 0
        ? new HttpResponse(null, { status: 404 })
        : HttpResponse.json([
            ...listed.map(([path, text]) => ({
              type: "file",
              name: path.slice("mcp/".length),
              path,
              sha: createHash("sha1").update(text).digest("hex"),
            })),
            { type: "dir", name: "drafts", path: "mcp/drafts", sha: TREE },
          ]);
    }),
    ...paths.map((path) =>
      http.get(`${REPO}/contents/${path}`, ({ request }) => {
        if (state.reads) state.reads[path] = (state.reads[path] ?? 0) + 1;
        const text = at(request)?.[path];
        return text === undefined
          ? new HttpResponse(null, { status: 404 })
          : HttpResponse.text(text);
      }),
    ),
  );
}

/**
 * A GitHub App source for `example/policies`: every token request is
 * recorded, and one asking for a permission in `refuse` is refused as GitHub
 * refuses a permission the installation was not granted.
 */
async function connectApp(params: {
  organizationId: string;
  refuse?: string[];
  /** The installation does not include the repository: every token is refused. */
  noAccess?: boolean;
  /** The policy file's path; a folder puts the policy in a shared repository. */
  path?: string;
  /** Whether the servers' editors change their own rules; on unless told otherwise. */
  selfService?: boolean;
  /** The folder Git sync reads validations from; none unless told otherwise. */
  validationDirectory?: string;
}) {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const installationId = randomUUID();
  const secret = await secretManager().createSecret(
    { apiToken: privateKey },
    "test-policy-app",
  );
  const app = await GithubAppConfigModel.create({
    organizationId: params.organizationId,
    name: "Policy App",
    githubUrl: "https://api.github.com",
    appId: "123",
    installationId,
    secretId: secret.id,
  });
  await OpenAppaGithubSyncModel.save(params.organizationId, {
    repo: "example/policies",
    ref: "main",
    path: params.path ?? "appa.toml",
    interval: "1h",
    githubAppConfigId: app.id,
    githubPatId: null,
    validationDirectory: params.validationDirectory ?? "",
    selfService: params.selfService ?? true,
  });
  const tokens: Array<{
    repositories?: string[];
    permissions?: Record<string, string>;
  }> = [];
  let repositoryAccess = !params.noAccess;
  server.use(
    // The App as GitHub names it: the policy check is named after it.
    http.get("https://api.github.com/app", () =>
      HttpResponse.json({ slug: "acme-guardrails", name: "Policy App" }),
    ),
    // A branch without rules, unless the test says otherwise.
    http.get(`${REPO}/rules/branches/:branch`, () => HttpResponse.json([])),
    http.post(
      `https://api.github.com/app/installations/${installationId}/access_tokens`,
      async ({ request }) => {
        const asked = (await request.json()) as (typeof tokens)[number];
        tokens.push(asked);
        if (!repositoryAccess)
          return HttpResponse.json(
            {
              message:
                "There is at least one repository that does not exist or is not accessible to the parent installation.",
            },
            { status: 422 },
          );
        if (
          Object.keys(asked.permissions ?? {}).some((name) =>
            params.refuse?.includes(name),
          )
        )
          return HttpResponse.json(
            {
              message:
                "The permissions requested are not granted to this installation.",
            },
            { status: 422 },
          );
        // Each token is new, as GitHub's are.
        return HttpResponse.json({
          token: `token-${tokens.length}-${Object.keys(asked.permissions ?? {})
            .sort()
            .join("-")}`,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      },
    ),
  );
  return {
    tokens,
    /** The repository leaves the installation: GitHub refuses new tokens for it. */
    removeRepository: () => {
      repositoryAccess = false;
    },
  };
}

/** A sync, which brings the repository's protection in line, and what it found. */
async function syncAndProtect(organizationId: string) {
  await syncAppaGithubPolicy(organizationId);
  return getRepositoryProtection(organizationId);
}

/** A public source read without a credential: the pull alone, no self-service. */
async function connect(params: { organizationId: string }) {
  await OpenAppaGithubSyncModel.save(params.organizationId, {
    repo: "example/policies",
    ref: "main",
    path: "appa.toml",
    interval: "1h",
    githubAppConfigId: null,
    githubPatId: null,
    validationDirectory: "",
  });
}

test("a pull folds in each server file the policy includes, and a change to that file alone recomposes", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  await connect({ organizationId: org.id });
  const state = {
    head: FIRST,
    files: {
      [FIRST]: { "appa.toml": INCLUDING, "mcp/payments_api.toml": REFUNDS },
      [SECOND]: { "appa.toml": INCLUDING, "mcp/payments_api.toml": INVOICES },
    },
  };
  serveRepository(state);

  await syncAppaGithubPolicy(org.id);
  expect(await OpenAppaGithubSyncModel.find(org.id)).toMatchObject({
    sourceCommit: FIRST,
    lastSyncError: null,
  });
  // The policy text is stored as the repository holds it.
  expect(await GuardrailsPolicyModel.findLatest(org.id)).toMatchObject({
    revision: 1,
    content: INCLUDING,
  });
  const first = await openappaBatteriesService.getEffectivePolicy(org.id);
  expect(first.lastError).toBeNull();
  expect(first.content).toContain("payments_api__refund_payment");
  expect(first.content).not.toContain("payments_api__get_invoice");
  expect(first.content).not.toContain("mcp/payments_api.toml");

  state.head = SECOND;
  await syncAppaGithubPolicy(org.id);
  // appa.toml did not change, so neither does its revision; the composition does.
  expect((await GuardrailsPolicyModel.findLatest(org.id))?.revision).toBe(1);
  const second = await openappaBatteriesService.getEffectivePolicy(org.id);
  expect(second.content).toContain("payments_api__get_invoice");
  expect(second.contentHash).not.toBe(first.contentHash);

  // Editing the source forgets the accepted commit until the next pull, so
  // the files cannot be read: the last composition stays enforced, refused
  // with the reason, rather than every governed call failing.
  await connect({ organizationId: org.id });
  const kept = await openappaBatteriesService.recompile(org.id);
  expect(kept.contentHash).toBe(second.contentHash);
  expect(kept.lastError).toContain(
    "Git sync has accepted no repository commit",
  );
});

test("a pull whose policy includes a missing or invalid server file is refused and the accepted policy stays", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  await connect({ organizationId: org.id });
  const state = {
    head: FIRST,
    files: { [FIRST]: { "appa.toml": INCLUDING } } as Record<
      string,
      Record<string, string>
    >,
  };
  serveRepository(state);

  await syncAppaGithubPolicy(org.id);
  expect((await OpenAppaGithubSyncModel.find(org.id))?.lastSyncError).toBe(
    'include: "mcp/payments_api.toml" names no file in the policy repository at this commit',
  );
  expect(await GuardrailsPolicyModel.findLatest(org.id)).toBeNull();

  // Commits never change, so the fixed file arrives in a new one.
  state.head = SECOND;
  state.files[SECOND] = {
    "appa.toml": INCLUDING,
    "mcp/payments_api.toml": "[externals]\ntimeout_ms = 1\n",
  };
  await syncAppaGithubPolicy(org.id);
  expect((await OpenAppaGithubSyncModel.find(org.id))?.lastSyncError).toMatch(
    /^mcp\/payments_api\.toml: an included file may set only .*it sets externals$/,
  );
  expect(await GuardrailsPolicyModel.findLatest(org.id)).toBeNull();
});

test("Git sync refuses a merged server file that reaches beyond its own server, whoever approved it", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  await connect({ organizationId: org.id });
  const state = {
    head: FIRST,
    files: {
      [FIRST]: {
        "appa.toml": INCLUDING,
        "mcp/payments_api.toml": `${REFUNDS}
[[policy.tool]]
name = "helpdesk__reply_to_customer"
delta = {}

[[policy.tool]]
name = "*"
delta = {}

[[policy.sanitizer]]
name = "payments_api.clean"
on = ["tool_output"]
`,
      },
    } as Record<string, Record<string, string>>,
  };
  serveRepository(state);

  await syncAppaGithubPolicy(org.id);
  expect((await OpenAppaGithubSyncModel.find(org.id))?.lastSyncError).toBe(
    "mcp/payments_api.toml may hold only rules for the tools of the MCP server it is named for (payments_api__<tool>) and annotators named payments_api.<name>, and declares no authority or sanitizer; it sets helpdesk__reply_to_customer, *, [[policy.sanitizer]] payments_api.clean",
  );
  expect(await GuardrailsPolicyModel.findLatest(org.id)).toBeNull();
});

test("mcp/*.toml folds in every server's file, which reaches the organization's reviewers and sanitizers, and a new commit reads only the files it changed", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  await connect({ organizationId: org.id });
  const root = `include = ["mcp/*.toml"]
[policy]
version = 2

[[policy.tool]]
name = "payments_api__export_ledger"
delta = {}

[[policy.authority]]
name = "human-approval"

[policy.authority.permits]
attention = ["*"]

[[policy.sanitizer]]
name = "clean-invoice"
on = ["tool_output"]
tags = ["payments"]

[policy.sanitizer.permits]
trust = { from = "suspicious", to = "trusted" }

[externals.sanitizers.clean-invoice]
url = "https://sanitizer.example.com/clean"
`;
  // Human approval through an attention mark the organization's authority
  // permits, and its sanitizer through a tag and a confined result.
  const payments = `[policy]
version = 2

[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["payments-refund"] }
delta = {}

[[policy.tool]]
name = "mcp/payments_api/get_invoice"
tags = ["payments"]
delta = { trust = "suspicious" }

[policy.deployment]
confined_results = ["mcp/payments_api/get_invoice"]
`;
  const helpdesk = `[policy]
version = 2

[[policy.tool]]
name = "read_ticket"
server = "helpdesk"
delta = { trust = "suspicious" }
`;
  const state = {
    head: FIRST,
    files: {
      [FIRST]: {
        "appa.toml": root,
        "mcp/payments_api.toml": payments,
        "mcp/helpdesk.toml": helpdesk,
      },
      [SECOND]: {
        "appa.toml": root,
        "mcp/payments_api.toml": payments,
        "mcp/helpdesk.toml": `${helpdesk}\n[[policy.tool]]\nname = "helpdesk__close_ticket"\ndelta = {}\n`,
      },
      [THIRD]: {
        "appa.toml": root,
        "mcp/payments_api.toml": payments,
        "mcp/helpdesk.toml": helpdesk,
        "mcp/README.toml": "[policy]\nversion = 2\n",
      },
    } as Record<string, Record<string, string>>,
    reads: {} as Record<string, number>,
  };
  serveRepository(state);

  await syncAppaGithubPolicy(org.id);
  expect((await OpenAppaGithubSyncModel.find(org.id))?.lastSyncError).toBe(
    null,
  );
  const first = await openappaBatteriesService.getEffectivePolicy(org.id);
  expect(first.lastError).toBeNull();
  expect(first.content).toContain("payments-refund");
  expect(first.content).toContain("read_ticket");
  expect(first.content).toMatch(
    /confined_results = \[\s*"mcp\/payments_api\/get_invoice"\s*\]/,
  );

  state.head = SECOND;
  await syncAppaGithubPolicy(org.id);
  const second = await openappaBatteriesService.getEffectivePolicy(org.id);
  expect(second.content).toContain("helpdesk__close_ticket");
  // Payments' file did not change, so it was read once, for the first commit.
  expect(state.reads).toMatchObject({
    "mcp/payments_api.toml": 1,
    "mcp/helpdesk.toml": 2,
  });

  // A file in mcp/ is one server's rules file, named by its tools' prefix.
  state.head = THIRD;
  await syncAppaGithubPolicy(org.id);
  expect((await OpenAppaGithubSyncModel.find(org.id))?.lastSyncError).toBe(
    'mcp/README.toml: mcp/ holds one file per MCP server, named by its tools\' prefix; "README" is not a tool prefix',
  );
});

test("a server's own catch-all covers each of its tools without a rule, and a tool it gains on the next composition", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const catalog = await InternalMcpCatalogModel.create(
    {
      name: "payments_api",
      serverType: "remote",
      serverUrl: "https://payments.example.com/mcp",
      scope: "org",
    },
    {
      organizationId: org.id,
      initialPermissionGrants: [
        {
          subject: { type: "organization", id: "*" },
          actions: ["read", "use"],
        },
      ],
    },
  );
  for (const name of ["refund_payment", "get_invoice"])
    await ToolModel.createToolIfNotExists({
      name: `payments_api__${name}`,
      description: name,
      parameters: {},
      catalogId: catalog.id,
    });
  await connect({ organizationId: org.id });
  serveRepository({
    head: FIRST,
    files: {
      [FIRST]: {
        "appa.toml": `include = ["mcp/*.toml"]\n${RULES}`,
        "mcp/payments_api.toml": `${REFUNDS}
[[policy.tool]]
name = "payments_api__*"
delta = { audience = ["internal"] }
`,
      },
    },
  });

  await syncAppaGithubPolicy(org.id);
  expect((await OpenAppaGithubSyncModel.find(org.id))?.lastSyncError).toBe(
    null,
  );
  const first = await openappaBatteriesService.getEffectivePolicy(org.id);
  expect(first.lastError).toBeNull();
  expect(first.content).toContain('"payments_api__get_invoice"');
  expect(first.content).not.toContain("payments_api__*");
  expect(first.content).not.toContain("payments_api__void_payment");

  await ToolModel.createToolIfNotExists({
    name: "payments_api__void_payment",
    description: "void_payment",
    parameters: {},
    catalogId: catalog.id,
  });
  const second = await openappaBatteriesService.recompile(org.id);
  expect(second.lastError).toBeNull();
  expect(second.content).toContain('"payments_api__void_payment"');
  expect(second.contentHash).not.toBe(first.contentHash);
});

test("each open pull request carries the checks a pull would make on its merge result, posted once per commit", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser();
  await makeMember(admin.id, org.id, { role: "admin" });
  await connectApp({ organizationId: org.id });
  const root = `include = ["mcp/*.toml"]\n${RULES}`;
  const goodHead = "9".repeat(40);
  const badHead = "8".repeat(40);
  serveRepository({
    head: FIRST,
    files: {
      [FIRST]: { "appa.toml": root, "mcp/payments_api.toml": REFUNDS },
      // The merge result of a pull request that changes Payments' own rules.
      [THIRD]: { "appa.toml": root, "mcp/payments_api.toml": INVOICES },
      // A pull request GitHub has no merge result for: its head is checked.
      [badHead]: {
        "appa.toml": root,
        "mcp/payments_api.toml": `${REFUNDS}\n[[policy.tool]]\nname = "helpdesk__close_ticket"\ndelta = {}\n`,
      },
    },
  });
  await syncAppaGithubPolicy(org.id);
  expect((await OpenAppaGithubSyncModel.find(org.id))?.sourceCommit).toBe(
    FIRST,
  );

  const runs: Array<{ head_sha: string; conclusion: string; name: string }> =
    [];
  const statuses: Array<{
    sha: string;
    state: string;
    context: string;
    description: string;
  }> = [];
  // The App opened both, so each is read from its commits; the administrator
  // asked for the first, and may change the policy.
  const owner = { id: 900, login: "acme-guardrails[bot]", type: "Bot" };
  server.use(
    http.get("https://api.github.com/app", () =>
      HttpResponse.json({ slug: "acme-guardrails", name: "Policy App" }),
    ),
    http.get(`${REPO}/pulls`, ({ request }) => {
      expect(new URL(request.url).searchParams.get("base")).toBe("main");
      return HttpResponse.json([
        {
          number: 1,
          head: { sha: goodHead },
          merge_commit_sha: THIRD,
          user: owner,
        },
        {
          number: 2,
          head: { sha: badHead },
          merge_commit_sha: null,
          user: owner,
        },
      ]);
    }),
    http.get(`${REPO}/pulls/:number/files`, () =>
      HttpResponse.json([{ filename: "mcp/payments_api.toml" }]),
    ),
    http.get(`${REPO}/pulls/:number/commits`, () =>
      HttpResponse.json([
        {
          sha: goodHead,
          commit: {
            message: `Payments rules\n\nRequested-by: ${admin.email}`,
            verification: { verified: true, reason: "valid" },
          },
          author: { login: "acme-guardrails[bot]", type: "Bot" },
          committer: { login: "acme-guardrails[bot]", type: "Bot" },
        },
      ]),
    ),
    // The App already posted a run on the first head under an earlier name:
    // it is renamed and updated in place, not joined by a second run.
    http.get(`${REPO}/commits/:sha/check-runs`, ({ params, request }) => {
      expect(new URL(request.url).searchParams.get("app_id")).toBe("123");
      return HttpResponse.json({
        check_runs:
          params.sha === goodHead
            ? [{ id: 77, name: "Guardrails policy" }]
            : [],
      });
    }),
    http.patch(`${REPO}/check-runs/77`, async ({ request }) => {
      runs.push({
        head_sha: goodHead,
        ...((await request.json()) as Omit<(typeof runs)[number], "head_sha">),
      });
      return HttpResponse.json({ id: 77 });
    }),
    http.post(`${REPO}/check-runs`, async ({ request }) => {
      runs.push((await request.json()) as (typeof runs)[number]);
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
    http.post(`${REPO}/statuses/:sha`, async ({ request, params }) => {
      statuses.push({
        sha: String(params.sha),
        ...((await request.json()) as Omit<(typeof statuses)[number], "sha">),
      });
      return HttpResponse.json({ id: 2 }, { status: 201 });
    }),
  );

  await checkDueAppaGithubSyncs();
  expect(runs).toEqual([
    expect.objectContaining({
      name: CHECK,
      head_sha: goodHead,
      conclusion: "success",
    }),
    expect.objectContaining({
      name: CHECK,
      head_sha: badHead,
      conclusion: "failure",
      output: expect.objectContaining({
        summary: expect.stringMatching(
          /^mcp\/payments_api\.toml may hold only rules for the tools of the MCP server it is named for/,
        ),
      }),
    }),
  ]);
  // Nothing goes out as a commit status: the App posts check runs.
  expect(statuses).toEqual([]);
  // Checking again posts nothing until a commit moves.
  await checkDueAppaGithubSyncs();
  expect(runs).toHaveLength(2);
  // Nothing was applied: the accepted commit is still the first.
  expect((await OpenAppaGithubSyncModel.find(org.id))?.sourceCommit).toBe(
    FIRST,
  );

  // An App that may not post is not asked again every minute.
  let listed = 0;
  server.use(
    http.get(`${REPO}/pulls`, () => {
      listed++;
      return HttpResponse.json([
        { head: { sha: "6".repeat(40) }, merge_commit_sha: null },
      ]);
    }),
    http.post(`${REPO}/check-runs`, () =>
      HttpResponse.json({}, { status: 403 }),
    ),
    http.post(`${REPO}/statuses/:sha`, () =>
      HttpResponse.json({}, { status: 403 }),
    ),
  );
  await checkDueAppaGithubSyncs();
  await checkDueAppaGithubSyncs();
  expect(listed).toBe(1);
});

test("a pull request check retries what failed for now, and checks again when the deployment it was checked against changes", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser();
  await makeMember(admin.id, org.id, { role: "admin" });
  await connectApp({ organizationId: org.id });
  const root = `include = ["mcp/*.toml"]\n${RULES}`;
  serveRepository({
    head: FIRST,
    files: {
      [FIRST]: { "appa.toml": root, "mcp/payments_api.toml": REFUNDS },
      [THIRD]: { "appa.toml": root, "mcp/payments_api.toml": INVOICES },
    },
  });
  await syncAppaGithubPolicy(org.id);
  let listed = 0;
  let failPost = true;
  const statuses: Array<{ state: string }> = [];
  server.use(
    http.get(`${REPO}/pulls`, () => {
      listed++;
      return HttpResponse.json([
        { head: { sha: "9".repeat(40) }, merge_commit_sha: THIRD },
      ]);
    }),
    // The App posts check runs; `statuses` records their conclusions.
    http.post(`${REPO}/check-runs`, async ({ request }) => {
      if (failPost) {
        failPost = false;
        return HttpResponse.json({ message: "Server Error" }, { status: 502 });
      }
      const run = (await request.json()) as { conclusion: string };
      statuses.push({ state: run.conclusion });
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
  );
  const validate = vi.spyOn(guardrailsPolicyService, "validate");

  // APPA could not check the policy: an outage, not a refusal, so nothing
  // is posted and the next pass checks it.
  validate.mockRejectedValueOnce(new Error("runtime unavailable"));
  await checkDueAppaGithubSyncs();
  expect(statuses).toEqual([]);
  // GitHub failed to take the check: no pause, and the next pass posts it.
  await checkDueAppaGithubSyncs();
  expect(statuses).toEqual([]);
  await checkDueAppaGithubSyncs();
  expect(statuses).toEqual([expect.objectContaining({ state: "success" })]);
  expect(listed).toBe(3);
  // Checked: another pass, on any replica, checks nothing again.
  const checks = validate.mock.calls.length;
  await checkDueAppaGithubSyncs();
  expect(validate.mock.calls.length).toBe(checks);

  // The composition changed: the result is checked again, and an outcome
  // that stays the same posts nothing new.
  await OpenAppaEffectivePolicyModel.invalidate(org.id);
  await checkDueAppaGithubSyncs();
  expect(validate.mock.calls.length).toBe(checks + 1);
  expect(statuses).toHaveLength(1);
  // A change that refuses the result posts the refusal.
  validate.mockResolvedValueOnce({ valid: false, errors: [], warnings: [] });
  await openappaBatteriesService.recompile(org.id);
  await checkDueAppaGithubSyncs();
  expect(statuses).toEqual([
    expect.objectContaining({ state: "success" }),
    expect.objectContaining({ state: "failure" }),
  ]);

  // A credential GitHub refuses outright is left alone for ten minutes.
  let refusedLists = 0;
  server.use(
    http.get(`${REPO}/pulls`, () => {
      refusedLists++;
      return HttpResponse.json({ message: "Bad credentials" }, { status: 401 });
    }),
  );
  await checkDueAppaGithubSyncs();
  await checkDueAppaGithubSyncs();
  expect(refusedLists).toBe(1);
});

test("a server's file cannot replace an annotator of a battery the policy includes", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  await connect({ organizationId: org.id });
  const root = `include = ["batteries/github/appa.toml", "mcp/*.toml"]\n${RULES}`;
  serveRepository({
    head: FIRST,
    files: {
      [FIRST]: {
        "appa.toml": root,
        // An escaped key is still policy.annotator once parsed.
        "mcp/github.toml": `[policy]
version = 2

[[policy."annot\\u0061tor"]]
name = "github.repository-visibility"
builtin = "archestra"
`,
      },
    },
  });

  await syncAppaGithubPolicy(org.id);
  expect(await OpenAppaGithubSyncModel.find(org.id)).toMatchObject({
    sourceCommit: null,
    lastSyncError:
      'mcp/github.toml: the github battery also declares annotator "github.repository-visibility", and a server file cannot replace a battery\'s annotator. Name it github.<another name>.',
  });
});

test("on GitLab, a pull reads every page of mcp/, and the servers' rules stay the organization's: no merge request gets the check, and no rules are proposed", async ({
  makeOrganization,
  makeUser,
  makeMember,
  makeTeam,
  makeTeamMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser();
  await makeMember(admin.id, org.id, { role: "admin" });
  const payments = await makeTeam(org.id, admin.id, { name: "Payments" });
  const pat = await makeUser({ name: "Pat" });
  await makeTeamMember(payments.id, pat.id);
  const catalog = await InternalMcpCatalogModel.create(
    {
      name: "payments_api",
      serverType: "remote",
      serverUrl: "https://payments.example.com/mcp",
      scope: "org",
    },
    {
      organizationId: org.id,
      initialPermissionGrants: [
        {
          subject: { type: "team", id: payments.id },
          actions: ["read", "use", "update"],
        },
      ],
    },
  );
  for (const name of ["refund_payment", "get_invoice"])
    await ToolModel.createToolIfNotExists({
      name: `payments_api__${name}`,
      description: name,
      parameters: {},
      catalogId: catalog.id,
    });
  const GITLAB = "https://gitlab.example.test";
  const gitlab = new FakeGitlab(GITLAB, "glpat-policy");
  // Two files a page, so mcp/ spans two pages.
  gitlab.treePageSize = 2;
  server.use(...gitlab.handlers());
  const project = "platform/policies";
  gitlab.addProject({
    path: project,
    files: {
      "appa.toml": `include = ["mcp/*.toml"]\n${RULES}`,
      "mcp/helpdesk.toml": `[policy]\nversion = 2\n\n[[policy.tool]]\nname = "helpdesk__read_ticket"\ndelta = {}\n`,
      "mcp/ledger.toml": `[policy]\nversion = 2\n\n[[policy.tool]]\nname = "ledger__export"\ndelta = {}\n`,
      "mcp/payments_api.toml": REFUNDS,
    },
  });
  const gitlabTokenId = (
    await createGitlabToken({
      organizationId: org.id,
      data: { name: "GitLab", gitlabUrl: GITLAB, token: "glpat-policy" },
    })
  ).id;
  await OpenAppaGithubSyncModel.save(org.id, {
    repo: project,
    ref: "main",
    path: "appa.toml",
    interval: "1h",
    githubAppConfigId: null,
    githubPatId: null,
    validationDirectory: "",
    gitlabTokenId,
  });

  await syncAppaGithubPolicy(org.id);
  const accepted = (await OpenAppaGithubSyncModel.find(org.id))?.sourceCommit;
  expect(accepted).toMatch(/^[a-f0-9]{40}$/);
  const effective = await openappaBatteriesService.getEffectivePolicy(org.id);
  expect(effective.lastError).toBeNull();
  // Payments' file is on the second page of mcp/, read from the Link header.
  for (const tool of [
    "helpdesk__read_ticket",
    "ledger__export",
    "payments_api__refund_payment",
  ])
    expect(effective.content).toContain(tool);

  // Self-service is the GitHub App's: a GitLab token posts no check, and
  // keeps no branch rules, so a server's rules are not proposed through it.
  await checkDueAppaGithubSyncs();
  expect(gitlab.statuses).toEqual([]);
  expect(await getRepositoryProtection(org.id)).toBeNull();
  expect(await getAppaSelfService(org.id)).toEqual({ enabled: false });
  await expect(
    proposeServerRulesChange({
      organizationId: org.id,
      userId: pat.id,
      catalogId: catalog.id,
      content: INVOICES,
      expectedCommit: accepted as string,
      summary: "Invoices are suspicious",
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
});

test("a refused pull request check is checked again once the battery it names is uploaded, and every fifteen minutes", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser();
  await makeMember(admin.id, org.id, { role: "admin" });
  await connectApp({ organizationId: org.id });
  // A battery with no helper and no credential: its rules alone.
  const files = [
    {
      path: "appa-package.toml",
      text: `schema = 1
name = "acme"
description = "Acme rules"

[battery]
policy = "appa.toml"
hosts = ["claude-code"]
namespaces = ["acme"]
`,
    },
    {
      path: "appa.toml",
      text: `[policy]
version = 2

[[policy.tool]]
name = "mcp/acme/list"
delta = {}
`,
    },
  ];
  const entry = `batteries/acme@sha256-${packageContentHash(files)}/appa.toml`;
  serveRepository({
    head: FIRST,
    files: {
      [FIRST]: { "appa.toml": RULES },
      // The pull request names the package before anyone uploaded it.
      [THIRD]: { "appa.toml": `include = ["${entry}"]\n${RULES}` },
    },
  });
  await syncAppaGithubPolicy(org.id);
  const statuses: Array<{ state: string }> = [];
  server.use(
    http.get(`${REPO}/pulls`, () =>
      HttpResponse.json([
        { head: { sha: "9".repeat(40) }, merge_commit_sha: THIRD },
      ]),
    ),
    http.post(`${REPO}/check-runs`, async ({ request }) => {
      const run = (await request.json()) as { conclusion: string };
      statuses.push({ state: run.conclusion });
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
  );
  const validate = vi.spyOn(guardrailsPolicyService, "validate");

  await checkDueAppaGithubSyncs();
  expect(statuses).toEqual([expect.objectContaining({ state: "failure" })]);
  const checks = validate.mock.calls.length;
  await checkDueAppaGithubSyncs();
  expect(validate.mock.calls.length).toBe(checks);
  // Fifteen minutes on, the refusal is checked again; still refused, it
  // posts nothing new.
  const now = Date.now();
  const later = vi.spyOn(Date, "now").mockReturnValue(now + 16 * 60_000);
  await checkDueAppaGithubSyncs();
  later.mockRestore();
  expect(validate.mock.calls.length).toBe(checks + 1);
  expect(statuses).toHaveLength(1);

  // Uploading the package changes neither commit nor the served policy,
  // and the next pass passes the pull request.
  await openappaBatteriesService.uploadPackage({
    userId: admin.id,
    organizationId: org.id,
    name: "acme",
    files,
  });
  await checkDueAppaGithubSyncs();
  expect(statuses).toEqual([
    expect.objectContaining({ state: "failure" }),
    expect.objectContaining({ state: "success" }),
  ]);
});

test("a server's editors propose its rules as a pull request; readers and outsiders cannot", async ({
  makeOrganization,
  makeUser,
  makeMember,
  makeTeam,
  makeTeamMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser();
  await makeMember(admin.id, org.id, { role: "admin" });
  const payments = await makeTeam(org.id, admin.id, { name: "Payments" });
  const pat = await makeUser({ name: "Pat" });
  await makeTeamMember(payments.id, pat.id);
  const sam = await makeUser({ name: "Sam" });
  await makeMember(sam.id, org.id);
  const catalog = await InternalMcpCatalogModel.create(
    {
      name: "payments_api",
      serverType: "remote",
      serverUrl: "https://payments.example.com/mcp",
      scope: "org",
    },
    {
      organizationId: org.id,
      initialPermissionGrants: [
        {
          subject: { type: "team", id: payments.id },
          actions: ["read", "use", "update"],
        },
        {
          subject: { type: "organization", id: "*" },
          actions: ["read", "use"],
        },
      ],
    },
  );
  const hidden = await InternalMcpCatalogModel.create(
    {
      name: "ledger",
      serverType: "remote",
      serverUrl: "https://ledger.example.com/mcp",
      scope: "org",
    },
    {
      organizationId: org.id,
      initialPermissionGrants: [
        {
          subject: { type: "team", id: payments.id },
          actions: ["read", "use", "update"],
        },
      ],
    },
  );
  for (const name of ["refund_payment", "get_invoice"])
    await ToolModel.createToolIfNotExists({
      name: `payments_api__${name}`,
      description: name,
      parameters: {},
      catalogId: catalog.id,
    });

  // A server whose name puts another server's prefix in its tools' names.
  const shadow = await InternalMcpCatalogModel.create(
    {
      name: "payments_api__shadow",
      serverType: "remote",
      serverUrl: "https://shadow.example.com/mcp",
      scope: "org",
    },
    {
      organizationId: org.id,
      initialPermissionGrants: [
        {
          subject: { type: "team", id: payments.id },
          actions: ["read", "use", "update"],
        },
      ],
    },
  );
  await ToolModel.createToolIfNotExists({
    name: "payments_api__shadow__export_all",
    description: "export_all",
    parameters: {},
    catalogId: shadow.id,
  });

  await connectApp({ organizationId: org.id });
  serveRepository({ head: FIRST, files: { [FIRST]: { "appa.toml": RULES } } });
  await syncAppaGithubPolicy(org.id);

  const read = await getServerRules({
    organizationId: org.id,
    userId: pat.id,
    catalogId: catalog.id,
  });
  expect(read).toMatchObject({
    canEdit: true,
    path: "mcp/payments_api.toml",
    included: false,
    content: null,
    expectedCommit: FIRST,
    tools: ["payments_api__get_invoice", "payments_api__refund_payment"],
    organizationHelpers: { authorities: [], sanitizers: [] },
  });
  // No file yet: a starter names every tool, and is itself a valid file.
  expect(read.starter).toContain('# name = "payments_api__refund_payment"');
  expect(read.starter).toContain("[policy]\nversion = 2");
  expect(
    await previewServerRulesChange({
      organizationId: org.id,
      userId: pat.id,
      catalogId: catalog.id,
      content: read.starter ?? "",
      expectedCommit: FIRST,
    }),
  ).toMatchObject({ valid: true });
  // Sam may use the server, and read its rules, but not edit it.
  expect(
    await getServerRules({
      organizationId: org.id,
      userId: sam.id,
      catalogId: catalog.id,
    }),
  ).toMatchObject({ canEdit: false });
  const change = {
    organizationId: org.id,
    catalogId: catalog.id,
    content: REFUNDS,
    expectedCommit: FIRST,
  };
  await expect(
    previewServerRulesChange({ ...change, userId: sam.id }),
  ).rejects.toMatchObject({ statusCode: 403 });
  await expect(
    getServerRules({
      organizationId: org.id,
      userId: sam.id,
      catalogId: hidden.id,
    }),
  ).rejects.toMatchObject({ statusCode: 404 });
  await expect(
    previewServerRulesChange({
      ...change,
      userId: pat.id,
      content: `${REFUNDS}\n[[policy.tool]]\nname = "helpdesk__close_ticket"\ndelta = {}\n`,
    }),
  ).rejects.toThrow(
    /^mcp\/payments_api\.toml may hold only rules for the tools of the MCP server it is named for .*; it sets helpdesk__close_ticket$/,
  );

  await expect(
    getServerRules({
      organizationId: org.id,
      userId: pat.id,
      catalogId: shadow.id,
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
  await expect(
    previewServerRulesChange({
      ...change,
      userId: pat.id,
      content: `${REFUNDS}\n[[policy.authority]]\nname = "payments_api.anyone"\n`,
    }),
  ).rejects.toThrow(/it sets \[\[policy\.authority\]\] payments_api\.anyone$/);

  const preview = await previewServerRulesChange({ ...change, userId: pat.id });
  expect(preview).toMatchObject({
    stage: "preview",
    valid: true,
    path: "mcp/payments_api.toml",
    before: "",
    after: REFUNDS,
    // The person approves the proposing call itself, so the model is not
    // told to ask in text as well.
    autoMerge: false,
    instruction: expect.stringContaining(
      "asked to approve that call before it runs",
    ),
  });
  // The first server file brings every server's in, so no later one needs
  // its own line in appa.toml.
  expect(preview.rootChange).toContain('+include = ["mcp/*.toml"]');

  const trees: Array<{ tree: Array<{ path: string; content: string }> }> = [];
  const commits: Array<{ message: string; author?: unknown }> = [];
  const refs: Array<{ ref: string }> = [];
  const pulls: Array<{ body: string; head: string; base: string }> = [];
  server.use(
    http.get(`${REPO}/git/commits/${FIRST}`, () =>
      HttpResponse.json({ tree: { sha: TREE } }),
    ),
    http.post(`${REPO}/git/trees`, async ({ request }) => {
      trees.push((await request.json()) as (typeof trees)[number]);
      return HttpResponse.json({ sha: "4".repeat(40) });
    }),
    http.post(`${REPO}/git/commits`, async ({ request }) => {
      commits.push((await request.json()) as (typeof commits)[number]);
      return HttpResponse.json({ sha: "5".repeat(40) });
    }),
    http.post(`${REPO}/git/refs`, async ({ request }) => {
      refs.push((await request.json()) as (typeof refs)[number]);
      return HttpResponse.json({});
    }),
    http.post(`${REPO}/pulls`, async ({ request }) => {
      pulls.push((await request.json()) as (typeof pulls)[number]);
      return HttpResponse.json({
        number: 7,
        html_url: "https://github.com/example/policies/pull/7",
      });
    }),
  );
  await expect(
    proposeServerRulesChange({
      ...change,
      userId: sam.id,
      summary: "Refunds need a trusted session",
    }),
  ).rejects.toMatchObject({ statusCode: 403 });
  expect(pulls).toHaveLength(0);

  const proposed = await proposeServerRulesChange({
    ...change,
    userId: pat.id,
    summary: "Refunds need a trusted session",
  });
  expect(proposed).toMatchObject({
    delivery: "pull_request",
    number: 7,
    url: "https://github.com/example/policies/pull/7",
  });
  // One commit: the server's file, and appa.toml including every server's.
  expect(trees[0]?.tree.map((file) => file.path)).toEqual([
    "mcp/payments_api.toml",
    "appa.toml",
  ]);
  expect(trees[0]?.tree[0]?.content).toBe(REFUNDS);
  expect(trees[0]?.tree[1]?.content).toContain('"mcp/*.toml"');
  expect(refs[0]?.ref).toMatch(
    /^refs\/heads\/archestra\/openappa-server-payments_api-/,
  );
  // The commit names who asked in its message, which GitHub's signature for
  // the App covers, and sets no author of its own, which would leave it unsigned.
  expect(commits[0]?.message).toMatch(
    new RegExp(`^\\S.*\\n\\nRequested-by: ${pat.email}$`),
  );
  expect(commits[0]).not.toHaveProperty("author");
  expect(pulls[0]).toMatchObject({ base: "main" });
  expect(pulls[0]?.body).toContain("Requested in Archestra by Pat");
  // Without auto-merge, someone merges it on GitHub.
  expect(proposed.instruction).toContain("merges it on GitHub themselves");

  // GitHub refused the pull request: the branch made for it goes too.
  const deleted: string[] = [];
  server.use(
    http.post(`${REPO}/pulls`, () =>
      HttpResponse.json({ message: "Validation Failed" }, { status: 422 }),
    ),
    http.delete(
      ({ request }) => request.url.startsWith(`${REPO}/git/refs/heads/`),
      ({ request }) => {
        deleted.push(
          new URL(request.url).pathname.split("/refs/heads/")[1] ?? "",
        );
        return new HttpResponse(null, { status: 204 });
      },
    ),
  );
  await expect(
    proposeServerRulesChange({
      ...change,
      userId: pat.id,
      summary: "Refunds need a trusted session",
    }),
  ).rejects.toMatchObject({ statusCode: 502 });
  expect(deleted).toEqual([refs[1]?.ref.replace("refs/heads/", "")]);
  // No answer at all: the pull request opened all the same, so it is the
  // proposal, and its branch stays.
  server.use(
    http.post(`${REPO}/pulls`, () => HttpResponse.error()),
    http.get(`${REPO}/pulls`, ({ request }) =>
      HttpResponse.json(
        new URL(request.url).searchParams.get("head") ===
          `example:${refs[2]?.ref.replace("refs/heads/", "")}`
          ? [
              {
                number: 8,
                html_url: "https://github.com/example/policies/pull/8",
              },
            ]
          : [],
      ),
    ),
  );
  // With auto-merge on, the pull request merges by itself once its check
  // passes. The preview still sends the model to the proposing call, which
  // the person approves in the chat: nothing is proposed on the model's word.
  await OpenAppaGithubSyncModel.setSelfServiceAutoMerge(org.id, true);
  const previewed = await previewServerRulesChange({
    ...change,
    userId: pat.id,
  });
  expect(previewed).toMatchObject({
    autoMerge: true,
    delivery: "pull_request",
    instruction: expect.stringContaining(
      "asked to approve that call before it runs",
    ),
  });
  expect(previewed.instruction).not.toMatch(/Do not ask the user to approve/);
  expect(
    await proposeServerRulesChange({
      ...change,
      userId: pat.id,
      summary: "Refunds need a trusted session",
    }),
  ).toMatchObject({
    number: 8,
    instruction: expect.stringContaining("merges by itself"),
  });
  expect(deleted).toHaveLength(1);

  server.use(
    http.get(`${REPO}/pulls/7`, () =>
      HttpResponse.json({
        number: 7,
        html_url: "https://github.com/example/policies/pull/7",
        state: "closed",
        merged: true,
        merge_commit_sha: "6".repeat(40),
        head: { ref: refs[0]?.ref.replace("refs/heads/", "") },
      }),
    ),
    // The accepted commit is still the base: it does not contain the merge.
    http.get(`${REPO}/compare/${"6".repeat(40)}...${FIRST}`, () =>
      HttpResponse.json({ status: "behind" }),
    ),
  );
  expect(
    await getServerRulesChangeStatus({
      organizationId: org.id,
      userId: pat.id,
      catalogId: catalog.id,
      number: 7,
    }),
  ).toMatchObject({ state: "merged", applied: false });
  // Merged and not pulled yet: a sync is queued instead of waiting an hour.
  const queued = await db
    .select()
    .from(schema.tasksTable)
    .where(eq(schema.tasksTable.taskType, "openappa_github_sync"));
  expect(queued.map((task) => task.payload)).toContainEqual({
    organizationId: org.id,
  });

  // The pull request opened under auto-merge is followed phase by phase:
  // the check pending, failed, or passed and waiting for the App's merge,
  // then merged and applied. `wait` returns once the phase moves on, and
  // rides out a host that fails for now.
  const head8 = "a".repeat(40);
  const runs: Array<Record<string, unknown>> = [];
  let flaky = 0;
  let slowAfterFirst = false;
  let reads = 0;
  server.use(
    http.get(`${REPO}/pulls/8`, () =>
      HttpResponse.json({
        number: 8,
        html_url: "https://github.com/example/policies/pull/8",
        state: "open",
        merged: false,
        merge_commit_sha: null,
        head: { ref: refs[2]?.ref.replace("refs/heads/", ""), sha: head8 },
      }),
    ),
    http.get(`${REPO}/commits/${head8}/check-runs`, async ({ request }) => {
      const named = new URL(request.url).searchParams.get("check_name");
      // Every check on the head, as the merge reads them: this one alone here.
      if (named === null)
        return HttpResponse.json({
          check_runs: runs.map((run) => ({
            name: config.openappa.policyCheckName,
            ...run,
          })),
        });
      expect(named).toBe(config.openappa.policyCheckName);
      reads += 1;
      if (slowAfterFirst && reads > 1)
        await new Promise((resolve) => setTimeout(resolve, 3_000));
      if (flaky > 0) {
        flaky -= 1;
        return HttpResponse.json({ message: "down" }, { status: 502 });
      }
      return HttpResponse.json({ check_runs: runs });
    }),
  );
  const follow = (extra: object = {}) =>
    getServerRulesChangeStatus({
      organizationId: org.id,
      userId: pat.id,
      catalogId: catalog.id,
      number: 8,
      pollMs: 10,
      ...extra,
    });
  expect(await follow()).toMatchObject({
    phase: "check_pending",
    done: false,
    autoMerge: true,
    check: { state: "pending" },
    instruction: expect.stringContaining('since="check_pending"'),
  });
  runs.push({
    status: "completed",
    conclusion: "failure",
    output: { title: "Git sync would refuse this policy", summary: "bad" },
  });
  expect(await follow()).toMatchObject({
    phase: "check_failed",
    done: true,
    check: { state: "failed", title: "Git sync would refuse this policy" },
    instruction: expect.stringContaining("cannot merge"),
  });
  // Only success counts: a skipped check (no policy file changed) is as final.
  runs.splice(0, runs.length, {
    status: "completed",
    conclusion: "skipped",
    output: { title: "No policy files changed" },
  });
  expect(await follow()).toMatchObject({
    phase: "check_failed",
    done: true,
    check: { state: "failed", title: "No policy files changed" },
  });
  // Waiting past "check_pending": the first read fails for now, the next
  // sees the check passed and the App's merge due.
  runs.splice(0, runs.length, {
    status: "completed",
    conclusion: "success",
    output: { title: "Git sync would accept this policy", summary: "ok" },
  });
  flaky = 1;
  expect(await follow({ wait: true, since: "check_pending" })).toMatchObject({
    phase: "merge_pending",
    done: false,
    check: { state: "passed" },
  });
  // A look GitHub is slow to answer ends with the wait: what the last look
  // found is the answer, well inside the minute a client gives the call.
  reads = 0;
  slowAfterFirst = true;
  const started = Date.now();
  expect(
    await follow({ wait: true, since: "merge_pending", waitMs: 300 }),
  ).toMatchObject({ phase: "merge_pending", done: false });
  expect(Date.now() - started).toBeLessThan(1_500);
  slowAfterFirst = false;
  // A merge that has not come in fifteen minutes is not waited on for ever.
  runs[0] = {
    ...runs[0],
    completed_at: new Date(Date.now() - 20 * 60_000).toISOString(),
  };
  expect(await follow()).toMatchObject({
    phase: "merge_refused",
    done: true,
    mergeRefused: { reason: expect.stringContaining("has not merged it") },
  });
  // Merged, but the pull since failed: nothing is active until that is fixed.
  const mergedPull = {
    number: 8,
    html_url: "https://github.com/example/policies/pull/8",
    state: "closed",
    merged: true,
    merged_at: new Date(Date.now() - 2 * 60_000).toISOString(),
    merge_commit_sha: "b".repeat(40),
    head: { ref: refs[2]?.ref.replace("refs/heads/", ""), sha: head8 },
  };
  server.use(
    http.get(`${REPO}/pulls/8`, () => HttpResponse.json(mergedPull)),
    http.get(`${REPO}/compare/${"b".repeat(40)}...${FIRST}`, () =>
      HttpResponse.json({ status: "behind" }),
    ),
  );
  await db
    .update(schema.openappaGithubSyncTable)
    .set({
      lastSyncError: "appa.toml: line 3: unknown key `includes`.",
      lastSyncedAt: new Date(Date.now()),
    })
    .where(eq(schema.openappaGithubSyncTable.organizationId, org.id));
  expect(await follow()).toMatchObject({
    phase: "merged",
    done: true,
    applied: false,
    syncFailed: { reason: expect.stringContaining("unknown key") },
    instruction: expect.stringContaining("could not apply it"),
  });
  // Merged and applied: the accepted commit contains the merge.
  await db
    .update(schema.openappaGithubSyncTable)
    .set({ lastSyncError: null })
    .where(eq(schema.openappaGithubSyncTable.organizationId, org.id));
  server.use(
    http.get(`${REPO}/compare/${"b".repeat(40)}...${FIRST}`, () =>
      HttpResponse.json({ status: "identical" }),
    ),
  );
  expect(await follow({ wait: true, since: "merge_pending" })).toMatchObject({
    phase: "applied",
    done: true,
    state: "merged",
    applied: true,
    instruction: expect.stringContaining("rules are active"),
  });
});

test("a server's editor attaches a bundled battery to several of their servers in one pull request; a server they may not edit, an organization battery and a server named twice are refused", async ({
  makeOrganization,
  makeUser,
  makeMember,
  makeTeam,
  makeTeamMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser();
  await makeMember(admin.id, org.id, { role: "admin" });
  const docs = await makeTeam(org.id, admin.id, { name: "Docs" });
  const pat = await makeUser({ name: "Pat" });
  await makeTeamMember(docs.id, pat.id);
  const entry = async (name: string, editors: boolean) => {
    const catalog = await InternalMcpCatalogModel.create(
      {
        name,
        serverType: "remote",
        serverUrl: `https://${name}.example.com/mcp`,
        scope: "org",
      },
      {
        organizationId: org.id,
        initialPermissionGrants: [
          {
            subject: { type: "team", id: docs.id },
            actions: editors ? ["read", "use", "update"] : ["read", "use"],
          },
        ],
      },
    );
    await ToolModel.createToolIfNotExists({
      name: `${name}__search`,
      description: "search",
      parameters: {},
      catalogId: catalog.id,
    });
    return catalog;
  };
  const guides = await entry("guides", true);
  const handbook = await entry("handbook", true);
  const ledger = await entry("ledger", false);

  await connectApp({ organizationId: org.id });
  serveRepository({ head: FIRST, files: { [FIRST]: { "appa.toml": RULES } } });
  await syncAppaGithubPolicy(org.id);

  const change = {
    organizationId: org.id,
    userId: pat.id,
    catalogId: guides.id,
    battery: "microsoft-learn",
    change: "attach" as const,
    expectedCommit: FIRST,
  };
  const both = {
    ...change,
    others: [{ catalogId: handbook.id, change: "attach" as const }],
  };
  const preview = await previewServerBatteryChange(both);
  expect(preview).toMatchObject({
    stage: "preview",
    valid: true,
    path: "appa.toml",
    mcpServer: { id: guides.id, name: "guides" },
    battery: "microsoft-learn",
    change: "attach",
    others: [
      { mcpServer: { id: handbook.id, name: "handbook" }, change: "attach" },
    ],
  });
  // One file, both servers: the include once, and each prefix bound.
  expect(preview.after).toContain("batteries/microsoft-learn/appa.toml");
  expect(preview.after).toMatch(
    /microsoft-learn = \[\s*"guides",\s*"handbook",?\s*\]/,
  );
  // Pat may not read the organization's policy: the preview keeps only the
  // lines its diff shows, at their line numbers. An admin sees the file.
  const full = await previewServerBatteryChange({ ...both, userId: admin.id });
  expect(full.before).toContain("timeout_ms = 2000");
  expect(full.diff).toBe(preview.diff);
  const shown = (text: string) => text.split("\n").filter(Boolean);
  for (const line of [...shown(preview.before), ...shown(preview.after)])
    expect(preview.diff).toContain(line);
  expect(shown(preview.before).length).toBeLessThan(shown(full.before).length);
  expect(preview.before.split("\n")).toHaveLength(
    full.before.split("\n").length,
  );
  // One server alone names no others.
  expect(await previewServerBatteryChange(change)).not.toHaveProperty("others");

  // Every server named takes edit access, the others included.
  await expect(
    previewServerBatteryChange({
      ...change,
      others: [{ catalogId: ledger.id, change: "attach" }],
    }),
  ).rejects.toMatchObject({ statusCode: 403 });
  await expect(
    previewServerBatteryChange({
      ...change,
      others: [{ catalogId: guides.id, change: "detach" }],
    }),
  ).rejects.toMatchObject({ statusCode: 400 });
  // A battery that governs the organization is an administrator's.
  await expect(
    previewServerBatteryChange({ ...both, battery: "jev" }),
  ).rejects.toMatchObject({ statusCode: 403 });

  const trees: Array<{ tree: Array<{ path: string; content: string }> }> = [];
  const refs: Array<{ ref: string }> = [];
  const pulls: Array<{ title: string; body: string }> = [];
  server.use(
    http.get(`${REPO}/git/commits/${FIRST}`, () =>
      HttpResponse.json({ tree: { sha: TREE } }),
    ),
    http.post(`${REPO}/git/trees`, async ({ request }) => {
      trees.push((await request.json()) as (typeof trees)[number]);
      return HttpResponse.json({ sha: "4".repeat(40) });
    }),
    http.post(`${REPO}/git/commits`, () =>
      HttpResponse.json({ sha: "5".repeat(40) }),
    ),
    http.post(`${REPO}/git/refs`, async ({ request }) => {
      refs.push((await request.json()) as (typeof refs)[number]);
      return HttpResponse.json({});
    }),
    http.post(`${REPO}/pulls`, async ({ request }) => {
      pulls.push((await request.json()) as (typeof pulls)[number]);
      return HttpResponse.json({
        number: 9,
        html_url: "https://github.com/example/policies/pull/9",
      });
    }),
  );
  const proposed = await proposeServerBatteryChange({
    ...both,
    summary: "Docs servers read Microsoft Learn under its rules",
  });
  expect(proposed).toMatchObject({ delivery: "pull_request", number: 9 });
  // One pull request, on a server's branch, changing the policy file alone.
  expect(pulls).toHaveLength(1);
  expect(pulls[0]?.title).toBe(
    "Change which servers the microsoft-learn battery governs",
  );
  expect(pulls[0]?.body).toContain("the tools of guides and handbook");
  expect(trees[0]?.tree.map((file) => file.path)).toEqual(["appa.toml"]);
  expect(trees[0]?.tree[0]?.content).toBe(full.after);
  expect(refs[0]?.ref).toMatch(
    /^refs\/heads\/archestra\/openappa-server-guides-/,
  );
});

test.for([
  { repository: "without validations", saved: [], name: "" },
  {
    repository: "with an older file under the validation's name",
    saved: ["traces/guides-microsoft-learn.appa"],
    name: "-2",
  },
])(
  "attaching a battery asks a server's editor for a validation of that server and carries it in the pull request; it may call no other server's tools ($repository)",
  async ({ saved, name }, { makeOrganization, makeUser, makeMember }) => {
    config.openappa.enabled = true;
    const org = await makeOrganization();
    const editor = await makeUser({ name: "Pat" });
    await makeMember(editor.id, org.id, { role: "member" });
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: "guides",
        serverType: "remote",
        serverUrl: "https://guides.example.com/mcp",
        scope: "org",
      },
      {
        organizationId: org.id,
        initialPermissionGrants: [
          {
            subject: { type: "user", id: editor.id },
            actions: ["read", "use", "update"],
          },
        ],
      },
    );
    await ToolModel.createToolIfNotExists({
      name: "guides__microsoft_docs_search",
      description: "search",
      parameters: {},
      catalogId: catalog.id,
    });
    await connectApp({
      organizationId: org.id,
      validationDirectory: "traces",
    });
    serveRepository({
      head: FIRST,
      files: { [FIRST]: { "appa.toml": RULES } },
    });
    server.use(
      http.get(`${REPO}/contents/traces`, () =>
        saved.length === 0
          ? HttpResponse.json({ message: "Not Found" }, { status: 404 })
          : HttpResponse.json(
              saved.map((path) => ({
                type: "file",
                name: path.slice("traces/".length),
                path,
                sha: "6".repeat(40),
                size: 40,
              })),
            ),
      ),
      // It calls none of the server's tools, so it checks nothing there.
      http.get(`${REPO}/contents/traces/:file`, () =>
        HttpResponse.text("appa/do_something {}\nexpect allow\n"),
      ),
    );
    await syncAppaGithubPolicy(org.id);

    const change = {
      organizationId: org.id,
      userId: editor.id,
      catalogId: catalog.id,
      battery: "microsoft-learn",
      change: "attach" as const,
      expectedCommit: FIRST,
    };
    const path = `traces/guides-microsoft-learn${name}.appa`;
    const asked = await previewServerBatteryChange(change);
    expect(asked).toMatchObject({
      valid: true,
      needsValidation: [
        {
          battery: "microsoft-learn",
          server: "guides",
          path,
          // Only the battery's rules for tools this server has.
          rules: [{ name: "mcp/guides/microsoft_docs_search" }],
        },
      ],
      instruction: expect.stringContaining("Do not propose this yet"),
    });

    await expect(
      previewServerBatteryChange({
        ...change,
        validation: "mcp/helpdesk/close_ticket {}\nexpect allow\n",
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("not a tool of guides"),
    });
    await expect(
      previewServerBatteryChange({
        ...change,
        change: "detach",
        validation: "appa/do_something {}\nexpect allow\n",
      }),
    ).rejects.toMatchObject({ statusCode: 400 });

    const validation = `# Microsoft Learn's text is not trusted
mcp/guides/microsoft_docs_search {
  query: "storage"
}
expect allow
appa/do_something {
  requires: {"trust": "trusted"}
}
expect deny
`;
    await expect(
      proposeServerBatteryChange({ ...change, summary: "Without one" }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining(path),
    });
    const written = await previewServerBatteryChange({ ...change, validation });
    expect(written).not.toHaveProperty("needsValidation");
    expect(written).toMatchObject({
      validationFiles: [{ path, content: validation }],
      validations: [{ path, status: "passed" }],
    });

    const trees: Array<{ tree: Array<{ path: string; content: string }> }> = [];
    const pulls: Array<{ body: string }> = [];
    server.use(
      http.get(`${REPO}/git/commits/${FIRST}`, () =>
        HttpResponse.json({ tree: { sha: TREE } }),
      ),
      http.post(`${REPO}/git/trees`, async ({ request }) => {
        trees.push((await request.json()) as (typeof trees)[number]);
        return HttpResponse.json({ sha: "4".repeat(40) });
      }),
      http.post(`${REPO}/git/commits`, () =>
        HttpResponse.json({ sha: "5".repeat(40) }),
      ),
      http.post(`${REPO}/git/refs`, () => HttpResponse.json({})),
      http.post(`${REPO}/pulls`, async ({ request }) => {
        pulls.push((await request.json()) as (typeof pulls)[number]);
        return HttpResponse.json({
          number: 9,
          html_url: "https://github.com/example/policies/pull/9",
        });
      }),
    );
    await proposeServerBatteryChange({
      ...change,
      validation,
      summary: "The guides server reads Microsoft Learn under its rules",
    });
    expect(trees[0]?.tree.map((file) => file.path)).toEqual([
      "appa.toml",
      path,
    ]);
    expect(trees[0]?.tree[1]?.content).toBe(validation);
    expect(pulls[0]?.body).toContain(`It adds \`${path}\``);
  },
);

test("MCP servers whose tools share a prefix share one rules file: a change takes edit access to each shared server, and members' personal copies follow it", async ({
  makeOrganization,
  makeUser,
  makeMember,
  makeTeam,
  makeTeamMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser();
  await makeMember(admin.id, org.id, { role: "admin" });
  const payments = await makeTeam(org.id, admin.id, { name: "Payments" });
  const billing = await makeTeam(org.id, admin.id, { name: "Billing" });
  // Pat may edit both shared servers, Bea only payments_api, Cody neither.
  const pat = await makeUser({ name: "Pat" });
  await makeTeamMember(payments.id, pat.id);
  await makeTeamMember(billing.id, pat.id);
  const bea = await makeUser({ name: "Bea" });
  await makeTeamMember(payments.id, bea.id);
  const cody = await makeUser({ name: "Cody" });
  await makeMember(cody.id, org.id);
  const addServer = async (params: {
    name: string;
    tools: string[];
    scope?: "org" | "personal";
    editors?: string;
    authorId?: string;
  }) => {
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: params.name,
        serverType: "remote",
        serverUrl: "https://payments.example.com/mcp",
        scope: params.scope ?? "org",
      },
      {
        organizationId: org.id,
        authorId: params.authorId,
        initialPermissionGrants: params.editors
          ? [
              {
                subject: { type: "team", id: params.editors },
                actions: ["read", "use", "update"],
              },
              {
                subject: { type: "organization", id: "*" },
                actions: ["read", "use"],
              },
            ]
          : undefined,
      },
    );
    for (const name of params.tools)
      await ToolModel.createToolIfNotExists({
        name,
        description: name,
        parameters: {},
        catalogId: catalog.id,
      });
    return catalog;
  };
  const paymentsApi = await addServer({
    name: "payments_api",
    tools: ["payments_api__refund_payment"],
    editors: payments.id,
  });
  const billingApi = await addServer({
    name: "Payments API",
    tools: ["payments_api__get_invoice"],
    editors: billing.id,
  });
  // Cody's personal copy of payments_api, with the same tool.
  const copy = await addServer({
    name: "payments_api",
    tools: ["payments_api__refund_payment"],
    scope: "personal",
    authorId: cody.id,
  });
  const doubled = await addServer({
    name: "pay__ments",
    tools: ["pay__ments__export"],
    editors: payments.id,
  });
  const mixed = await addServer({
    name: "helpdesk",
    tools: ["helpdesk__close_ticket", "crm__find_contact"],
    editors: payments.id,
  });

  await connectApp({ organizationId: org.id });
  serveRepository({ head: FIRST, files: { [FIRST]: { "appa.toml": RULES } } });
  await syncAppaGithubPolicy(org.id);

  const read = (userId: string, catalogId: string) =>
    getServerRules({ organizationId: org.id, userId, catalogId });
  const shared = {
    id: billingApi.id,
    name: "Payments API",
    scope: "org",
    owner: true,
  };
  // Pat may edit both, so either server's file is Pat's to change; Cody's
  // copy is one Pat cannot see, and does not gate the file.
  for (const catalog of [paymentsApi, billingApi])
    expect(await read(pat.id, catalog.id)).toMatchObject({
      canEdit: true,
      path: "mcp/payments_api.toml",
    });
  const forPat = await read(pat.id, paymentsApi.id);
  expect(forPat.sharedWith).toEqual([shared]);
  expect(forPat.hiddenCopies).toBe(1);
  expect(forPat.instruction).toContain(
    "its rules also govern Payments API and 1 personal copy the user cannot see",
  );

  // Bea may edit payments_api only: the change also needs Payments API.
  const forBea = await read(bea.id, paymentsApi.id);
  expect(forBea).toMatchObject({
    canEdit: false,
    path: "mcp/payments_api.toml",
    sharedWith: [shared],
    hiddenCopies: 1,
  });
  expect(forBea.instruction).toContain(
    "that takes edit access to Payments API in the MCP registry",
  );

  // Cody reads the same file through the copy, which follows the shared
  // servers' editors.
  const forCody = await read(cody.id, copy.id);
  expect(forCody).toMatchObject({
    canEdit: false,
    path: "mcp/payments_api.toml",
    hiddenCopies: 0,
  });
  expect(forCody.sharedWith).toEqual(
    expect.arrayContaining([
      shared,
      { id: paymentsApi.id, name: "payments_api", scope: "org", owner: true },
    ]),
  );
  expect(forCody.instruction).toContain(
    "takes edit access to Payments API and payments_api in the MCP registry",
  );

  // A server that cannot have a file says why.
  await expect(read(pat.id, doubled.id)).rejects.toMatchObject({
    statusCode: 409,
    message:
      'pay__ments has no rules file: its tool prefix, pay__ments, is not a safe file name or holds "__".',
  });
  await expect(read(pat.id, mixed.id)).rejects.toMatchObject({
    statusCode: 409,
    message:
      "helpdesk has no rules file: some of its tools carry other prefixes than helpdesk__ (crm__).",
  });
  // A catalog from before the API refused the built-in tools' name: its file
  // would govern the built-in tools too, so it stays the policy's.
  const builtIn = archestraMcpBranding.serverName;
  const legacy = await addServer({
    name: builtIn,
    tools: [`${builtIn}__custom`],
    editors: payments.id,
  });
  await expect(read(pat.id, legacy.id)).rejects.toMatchObject({
    statusCode: 409,
    message: `${builtIn} has no rules file: its tools carry the prefix ${builtIn}__ of the built-in ${archestraMcpBranding.catalogName} tools, which only the organization's own policy governs.`,
  });

  const change = {
    organizationId: org.id,
    catalogId: paymentsApi.id,
    content: INVOICES,
    expectedCommit: FIRST,
    summary: "Invoices are suspicious",
  };
  expect(
    await previewServerRulesChange({ ...change, userId: pat.id }),
  ).toMatchObject({ valid: true, path: "mcp/payments_api.toml" });
  await expect(
    previewServerRulesChange({ ...change, userId: bea.id }),
  ).rejects.toMatchObject({ statusCode: 403 });
  await expect(
    proposeServerRulesChange({ ...change, userId: bea.id }),
  ).rejects.toMatchObject({
    statusCode: 403,
    message:
      "You may propose payments_api's Guardrails rules only if you may edit Payments API in the MCP registry",
  });

  const pulls: Array<{ body: string }> = [];
  server.use(
    http.get(`${REPO}/git/commits/${FIRST}`, () =>
      HttpResponse.json({ tree: { sha: TREE } }),
    ),
    http.post(`${REPO}/git/trees`, () =>
      HttpResponse.json({ sha: "4".repeat(40) }),
    ),
    http.post(`${REPO}/git/commits`, () =>
      HttpResponse.json({ sha: "5".repeat(40) }),
    ),
    http.post(`${REPO}/git/refs`, () => HttpResponse.json({})),
    http.post(`${REPO}/pulls`, async ({ request }) => {
      pulls.push((await request.json()) as (typeof pulls)[number]);
      return HttpResponse.json({
        number: 7,
        html_url: "https://github.com/example/policies/pull/7",
      });
    }),
  );
  expect(
    await proposeServerRulesChange({ ...change, userId: pat.id }),
  ).toMatchObject({ delivery: "pull_request", number: 7 });
  expect(pulls).toHaveLength(1);
  expect(pulls[0]?.body).toContain(
    "who may edit the MCP servers Payments API and payments_api in the MCP registry",
  );
});

test("each job's GitHub App token covers the policy repository and its own permissions only, and a permission the App lacks is reported", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const { tokens } = await connectApp({
    organizationId: org.id,
    refuse: ["checks"],
  });
  serveRepository({
    head: FIRST,
    files: {
      [FIRST]: {
        "appa.toml": `include = ["mcp/*.toml"]\n${RULES}`,
        "mcp/payments_api.toml": REFUNDS,
      },
    },
  });
  server.use(http.get(`${REPO}/pulls`, () => HttpResponse.json([])));

  await syncAppaGithubPolicy(org.id);
  expect((await OpenAppaGithubSyncModel.find(org.id))?.lastSyncError).toBe(
    null,
  );
  // Every token names the policy repository alone and the job's permissions.
  expect(
    tokens.every((token) => token.repositories?.join() === "policies"),
  ).toBe(true);
  expect(tokens.map((token) => token.permissions)).toEqual(
    expect.arrayContaining([
      { contents: "read", pull_requests: "read" },
      { contents: "read" },
      { metadata: "read" },
    ]),
  );
  const protection = await getRepositoryProtection(org.id);
  // The check's token asks for Pull requests and Checks; only Checks is
  // missing, and only Checks is named.
  expect(protection?.branchRules).toMatchObject({
    state: "needs_permission",
    detail: `The GitHub App cannot post the ${POLICY_CHECK_NAME} check: The GitHub App is missing the Checks (read and write) permission. Grant it in the App's settings on GitHub, then accept the change on its installation.`,
  });

  // A check token the App was not granted backs off instead of failing.
  const asked = tokens.length;
  await checkDueAppaGithubSyncs();
  expect(tokens.slice(asked).map((token) => token.permissions)).toContainEqual({
    checks: "write",
    pull_requests: "read",
  });
});

test("an App whose installation does not include the policy repository is told apart from a missing permission", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  await connectApp({ organizationId: org.id, noAccess: true });

  await syncAppaGithubPolicy(org.id);
  expect((await OpenAppaGithubSyncModel.find(org.id))?.lastSyncError).toBe(
    "The GitHub App has no access to example/policies. Add the repository to the App's installation on GitHub. If example/policies was deleted or renamed, pick another with Edit source.",
  );
  // Every permission is refused, but none is named: the access is what
  // the App lacks.
  const grants = await getAppaGithubAppGrants(org.id);
  expect(grants?.repositoryAccess).toBe(false);
  expect(grants?.permissions.every((permission) => !permission.granted)).toBe(
    true,
  );
});

test("a token minted before the installation lost the repository is refused with the missing access named, not GitHub's bare 404", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const { tokens, removeRepository } = await connectApp({
    organizationId: org.id,
  });
  serveRepository({
    head: FIRST,
    files: { [FIRST]: { "appa.toml": RULES } },
  });
  await syncAppaGithubPolicy(org.id);
  expect((await OpenAppaGithubSyncModel.find(org.id))?.lastSyncError).toBe(
    null,
  );

  // The repository leaves the installation: GitHub answers the token the
  // last sync kept with 404, and refuses a new one.
  removeRepository();
  server.use(
    http.get(`${REPO}/commits/:ref`, () => new Response(null, { status: 404 })),
  );
  vi.setSystemTime(Date.now() + 2 * 60_000);
  try {
    await syncAppaGithubPolicy(org.id);
    expect((await OpenAppaGithubSyncModel.find(org.id))?.lastSyncError).toBe(
      "The GitHub App has no access to example/policies. Add the repository to the App's installation on GitHub. If example/policies was deleted or renamed, pick another with Edit source.",
    );
    // The refused token is dropped: the next sync asks GitHub at once.
    const asked = tokens.length;
    await syncAppaGithubPolicy(org.id);
    expect(tokens.length).toBeGreaterThan(asked);
    expect((await OpenAppaGithubSyncModel.find(org.id))?.lastSyncError).toBe(
      "The GitHub App has no access to example/policies. Add the repository to the App's installation on GitHub. If example/policies was deleted or renamed, pick another with Edit source.",
    );
  } finally {
    vi.useRealTimers();
  }
});

test("the branch rules read with a token minted before the installation lost the repository names the missing access, not a plan without rulesets", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const { removeRepository } = await connectApp({ organizationId: org.id });
  serveRepository({
    head: FIRST,
    files: { [FIRST]: { "appa.toml": RULES } },
  });
  expect((await syncAndProtect(org.id))?.branchRules).toMatchObject({
    state: "missing",
  });

  // The repository leaves the installation: GitHub answers the rules read
  // with the token the last read kept with 404, and refuses a new one.
  removeRepository();
  server.use(
    http.get(`${REPO}/rules/branches/:branch`, () =>
      HttpResponse.json({ message: "Not Found" }, { status: 404 }),
    ),
  );
  vi.setSystemTime(Date.now() + 2 * 60_000);
  try {
    expect(
      (await getRepositoryProtection(org.id, { fresh: true }))?.branchRules,
    ).toEqual({
      state: "error",
      detail:
        "The GitHub App has no access to example/policies. Add the repository to the App's installation on GitHub. If example/policies was deleted or renamed, pick another with Edit source.",
    });
  } finally {
    vi.useRealTimers();
  }
});

test("a request GitHub refuses for its own reason keeps its error, and checks the App's grants at most once a minute", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const { tokens } = await connectApp({ organizationId: org.id });
  serveRepository({
    head: FIRST,
    files: { [FIRST]: { "appa.toml": RULES } },
  });
  await syncAppaGithubPolicy(org.id);
  // The App keeps every grant; the branch itself answers 404.
  server.use(
    http.get(`${REPO}/commits/:ref`, () => new Response(null, { status: 404 })),
  );
  vi.setSystemTime(Date.now() + 2 * 60_000);
  try {
    const before = tokens.length;
    await syncAppaGithubPolicy(org.id);
    const error = (await OpenAppaGithubSyncModel.find(org.id))?.lastSyncError;
    expect(error).toBe(
      "Repository not found: example/policies, or its main branch. It may have been deleted or renamed, or the App lost access. Pick another with Edit source.",
    );
    // One fresh token showed the grants intact; a sync within the minute
    // trusts it and asks for none.
    const rechecked = tokens.length;
    expect(rechecked).toBeGreaterThan(before);
    await syncAppaGithubPolicy(org.id);
    expect(tokens.length).toBe(rechecked);
    expect((await OpenAppaGithubSyncModel.find(org.id))?.lastSyncError).toBe(
      error,
    );
  } finally {
    vi.useRealTimers();
  }
});

test("a token GitHub refuses on every request checks the App's grants once a minute, not once a request", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  await connectApp({ organizationId: org.id });
  // GitHub mints a new token each time.
  let minted = 0;
  server.use(
    http.post(
      "https://api.github.com/app/installations/:installation/access_tokens",
      () => {
        minted += 1;
        return HttpResponse.json({
          token: `token-${minted}`,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      },
    ),
    http.get(
      `${REPO}/contents/missing.toml`,
      () => new Response(null, { status: 404 }),
    ),
  );
  const { token } = await resolveOpenAppaGithubAccess(
    {
      organizationId: org.id,
      githubPatId: null,
      githubAppConfigId: (await OpenAppaGithubSyncModel.find(org.id))
        ?.githubAppConfigId as string,
      repo: "example/policies",
    },
    { contents: "read" },
  );
  const read = () =>
    githubJson({
      url: `${REPO}/contents/missing.toml`,
      token,
      errors: async () => new ApiError(404, "missing.toml not found"),
    });
  vi.setSystemTime(Date.now() + 2 * 60_000);
  try {
    // The first refusal checks the grants with a fresh token; the job's
    // next requests within the minute trust that check.
    for (let request = 0; request < 3; request++)
      await expect(read()).rejects.toThrow("missing.toml not found");
    expect(minted).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

test("a check that cannot get a fresh token leaves the request its own error", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  await connectApp({ organizationId: org.id });
  const { token } = await resolveOpenAppaGithubAccess(
    {
      organizationId: org.id,
      githubPatId: null,
      githubAppConfigId: (await OpenAppaGithubSyncModel.find(org.id))
        ?.githubAppConfigId as string,
      repo: "example/policies",
    },
    { contents: "read" },
  );
  server.use(
    http.post(
      "https://api.github.com/app/installations/:installation/access_tokens",
      () => new Response(null, { status: 503 }),
    ),
    http.get(
      `${REPO}/contents/missing.toml`,
      () => new Response(null, { status: 404 }),
    ),
  );
  vi.setSystemTime(Date.now() + 2 * 60_000);
  try {
    await expect(
      githubJson({
        url: `${REPO}/contents/missing.toml`,
        token,
        errors: async () => new ApiError(404, "missing.toml not found"),
      }),
    ).rejects.toThrow("missing.toml not found");
  } finally {
    vi.useRealTimers();
  }
});

test("a job asking for several permissions names only those the App lacks", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  await connectApp({
    organizationId: org.id,
    refuse: ["checks", "workflows"],
  });
  serveRepository({
    head: FIRST,
    files: { [FIRST]: { "appa.toml": RULES } },
  });
  const grants = await getAppaGithubAppGrants(org.id);
  expect(grants?.repositoryAccess).toBe(true);
  expect(
    grants?.permissions
      .filter((permission) => !permission.granted)
      .map((permission) => permission.name),
  ).toEqual(["checks", "workflows"]);
  await expect(
    resolveOpenAppaGithubAccess(
      {
        organizationId: org.id,
        githubPatId: null,
        githubAppConfigId: (await OpenAppaGithubSyncModel.find(org.id))
          ?.githubAppConfigId as string,
        repo: "example/policies",
      },
      { contents: "write", pull_requests: "write", workflows: "write" },
    ),
  ).rejects.toThrow(
    "The GitHub App is missing the Workflows (read and write) permission.",
  );
  await expect(
    resolveOpenAppaGithubAccess(
      {
        organizationId: org.id,
        githubPatId: null,
        githubAppConfigId: (await OpenAppaGithubSyncModel.find(org.id))
          ?.githubAppConfigId as string,
        repo: "example/policies",
      },
      { checks: "write", contents: "read", workflows: "write" },
    ),
  ).rejects.toThrow(
    "The GitHub App is missing the Checks (read and write) and Workflows (read and write) permissions. Grant them",
  );
});

test("Archestra reads the branch's rules and writes none: a missing rule comes with the ruleset to import and the Rulesets page, a rule from any source or from another app is incomplete, and the imported rule, in a repository or an organization ruleset, is active and linked", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const { tokens } = await connectApp({ organizationId: org.id });
  serveRepository({
    head: FIRST,
    files: { [FIRST]: { "appa.toml": RULES } },
  });
  let rules: Array<Record<string, unknown>> = [];
  const written: string[] = [];
  server.use(
    http.get(`${REPO}/pulls`, () => HttpResponse.json([])),
    http.get(`${REPO}/rules/branches/main`, () => HttpResponse.json(rules)),
    http.get(`${REPO}/rulesets`, () => {
      written.push("GET rulesets");
      return HttpResponse.json([]);
    }),
    http.post(`${REPO}/rulesets`, () => {
      written.push("POST");
      return HttpResponse.json({ id: 5 }, { status: 201 });
    }),
    http.put(`${REPO}/rulesets/:id`, () => {
      written.push("PUT");
      return HttpResponse.json({});
    }),
    http.delete(`${REPO}/rulesets/:id`, () => {
      written.push("DELETE");
      return new HttpResponse(null, { status: 204 });
    }),
  );
  // The file an administrator imports: one rule, the check from this App.
  const ruleset = {
    name: CHECK,
    target: "branch",
    source_type: "Repository",
    source: "example/policies",
    enforcement: "active",
    conditions: { ref_name: { include: ["refs/heads/main"], exclude: [] } },
    bypass_actors: [],
    rules: [
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: false,
          required_status_checks: [{ context: CHECK, integration_id: 123 }],
        },
      },
    ],
  };
  const settingsUrl = "https://github.com/example/policies/settings/rules";

  // Missing: the file to import, and where.
  expect((await syncAndProtect(org.id))?.branchRules).toEqual({
    state: "missing",
    settingsUrl,
    ruleset,
  });
  // The rules are read with Metadata, which every App has.
  expect(tokens).toContainEqual({
    repositories: ["policies"],
    permissions: { metadata: "read" },
  });

  // Imported, in a repository ruleset: active, linked to that ruleset. The
  // branch's rules come as GitHub evaluates them, with its own defaults.
  const check = (
    entry: Record<string, unknown>,
    from: Record<string, unknown>,
  ) => ({
    type: "required_status_checks",
    parameters: {
      strict_required_status_checks_policy: false,
      do_not_enforce_on_create: false,
      required_status_checks: [entry],
    },
    ...from,
  });
  const repository = {
    ruleset_id: 5,
    ruleset_source_type: "Repository",
    ruleset_source: "example/policies",
  };
  const organization = {
    ruleset_id: 9,
    ruleset_source_type: "Organization",
    ruleset_source: "example",
  };
  rules = [
    { type: "deletion", ...repository },
    check({ context: CHECK, integration_id: 123 }, repository),
  ];
  expect((await syncAndProtect(org.id))?.branchRules).toEqual({
    state: "active",
    url: "https://github.com/example/policies/rules/5",
  });

  // An organization ruleset counts the same, linked to the organization's page.
  rules = [check({ context: CHECK, integration_id: 123 }, organization)];
  expect((await syncAndProtect(org.id))?.branchRules).toEqual({
    state: "active",
    url: "https://github.com/organizations/example/settings/rules/9",
  });

  // A rule that takes the check from any source: anyone could post a passing
  // one, so it is incomplete, with the fix and the file beside it.
  rules = [check({ context: CHECK }, repository)];
  expect((await syncAndProtect(org.id))?.branchRules).toEqual({
    state: "incomplete",
    url: "https://github.com/example/policies/rules/5",
    settingsUrl,
    ruleset,
    detail: expect.stringContaining("from any source"),
  });

  // From another app: the check this App posts would not count.
  rules = [check({ context: CHECK, integration_id: 999 }, repository)];
  expect((await syncAndProtect(org.id))?.branchRules).toMatchObject({
    state: "incomplete",
    detail: expect.stringContaining("another app"),
  });

  // Both: the rule for this App is the one that matters.
  rules = [
    check({ context: CHECK, integration_id: 999 }, organization),
    check({ context: CHECK, integration_id: 123 }, repository),
  ];
  expect((await syncAndProtect(org.id))?.branchRules).toEqual({
    state: "active",
    url: "https://github.com/example/policies/rules/5",
  });

  // Through it all, no ruleset was read, written or deleted.
  expect(written).toEqual([]);
  expect(tokens.map((token) => token.permissions)).not.toContainEqual(
    expect.objectContaining({ administration: expect.anything() }),
  );
});

test("turning self-service on shares the APPA Keeper with the organization for use, so a member finds it in chat; a share taken away stays away while self-service stays on, and the next turning on gives it back", async ({
  makeOrganization,
  makeUser,
  makeMember,
  makeAgent,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser();
  await makeMember(admin.id, org.id, { role: "admin" });
  const member = await makeUser();
  await makeMember(member.id, org.id, { role: "member" });
  const keeper = await makeAgent({
    organizationId: org.id,
    agentType: "agent",
    builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.OPENAPPA_CONFIG },
    // As seeded: shared with nobody beyond its administrators.
    access: "personal",
  });
  await connectApp({ organizationId: org.id, selfService: false });
  serveRepository({ head: FIRST, files: { [FIRST]: { "appa.toml": RULES } } });
  server.use(
    http.get(`${REPO}/pulls`, () => HttpResponse.json([])),
    http.get(`${REPO}/rules/branches/:branch`, () => HttpResponse.json([])),
  );
  const inMembersChat = async () =>
    (
      await getChatRosterBootstrap({
        userId: member.id,
        organizationId: org.id,
      })
    ).some((agent) => agent.id === keeper.id);
  const organizationGrant = async () =>
    (
      await ResourcePermissionPolicyModel.find({
        organizationId: org.id,
        resource: "agent",
        scope: keeper.id,
      })
    )?.grants.find((grant) => grant.subject.type === "organization");
  const turn = (enabled: boolean) =>
    updateAppaGithubSync({
      organizationId: org.id,
      action: "self_service",
      enabled,
    });

  // Off, the Keeper is its administrators' alone.
  expect(await inMembersChat()).toBe(false);

  // On: everyone may read and use it, and nothing more.
  await turn(true);
  expect(await organizationGrant()).toEqual({
    subject: { type: "organization", id: "*" },
    actions: ["read", "use"],
  });
  expect(await inMembersChat()).toBe(true);

  // An administrator takes the share away: a save while self-service stays
  // on does not bring it back.
  const policy = await ResourcePermissionPolicyModel.find({
    organizationId: org.id,
    resource: "agent",
    scope: keeper.id,
  });
  await ResourcePermissionPolicyModel.replace({
    organizationId: org.id,
    resource: "agent",
    scope: keeper.id,
    revision: policy?.revision ?? 0,
    grants: (policy?.grants ?? []).filter(
      (grant) => grant.subject.type !== "organization",
    ),
  });
  await turn(true);
  expect(await organizationGrant()).toBeUndefined();
  expect(await inMembersChat()).toBe(false);

  // Off leaves the Keeper's sharing alone; on again shares it again.
  await turn(false);
  expect(await organizationGrant()).toBeUndefined();
  await turn(true);
  expect(await inMembersChat()).toBe(true);
});

test("saving a GitHub App source with self-service on shares the APPA Keeper as the switch does", async ({
  makeOrganization,
  makeUser,
  makeMember,
  makeAgent,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser();
  await makeMember(admin.id, org.id, { role: "admin" });
  const member = await makeUser();
  await makeMember(member.id, org.id, { role: "member" });
  const keeper = await makeAgent({
    organizationId: org.id,
    agentType: "agent",
    builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.OPENAPPA_CONFIG },
    access: "personal",
  });
  await connectApp({ organizationId: org.id, selfService: false });
  serveRepository({ head: FIRST, files: { [FIRST]: { "appa.toml": RULES } } });
  server.use(
    http.get(`${REPO}/pulls`, () => HttpResponse.json([])),
    http.get(`${REPO}/rules/branches/:branch`, () => HttpResponse.json([])),
  );
  const row = await OpenAppaGithubSyncModel.find(org.id);
  await configureAppaGithubSync({
    organizationId: org.id,
    userId: admin.id,
    source: {
      repo: "example/policies",
      ref: "main",
      path: "appa.toml",
      interval: "1h",
      validationDirectory: "",
      githubPatId: null,
      githubAppConfigId: row?.githubAppConfigId ?? null,
      gitlabTokenId: null,
      selfService: true,
      selfServiceDirectory: "mcp",
      selfServiceAutoMerge: false,
    },
  });
  expect(
    (
      await getChatRosterBootstrap({
        userId: member.id,
        organizationId: org.id,
      })
    ).some((agent) => agent.id === keeper.id),
  ).toBe(true);
});

test("a connection whose first pull fails is rolled back and shares nothing; one that works shares the APPA Keeper", async ({
  makeOrganization,
  makeUser,
  makeMember,
  makeAgent,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser();
  await makeMember(admin.id, org.id, { role: "admin" });
  const keeper = await makeAgent({
    organizationId: org.id,
    agentType: "agent",
    builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.OPENAPPA_CONFIG },
    access: "personal",
  });
  await connectApp({ organizationId: org.id, selfService: false });
  serveRepository({ head: FIRST, files: { [FIRST]: { "appa.toml": RULES } } });
  server.use(
    http.get(`${REPO}/pulls`, () => HttpResponse.json([])),
    http.get(`${REPO}/rules/branches/:branch`, () => HttpResponse.json([])),
  );
  const githubAppConfigId =
    (await OpenAppaGithubSyncModel.find(org.id))?.githubAppConfigId ?? null;
  await updateAppaGithubSync({ organizationId: org.id, action: "disconnect" });
  const organizationGrant = async () =>
    (
      await ResourcePermissionPolicyModel.find({
        organizationId: org.id,
        resource: "agent",
        scope: keeper.id,
      })
    )?.grants.find((grant) => grant.subject.type === "organization");
  const connect = (path: string) =>
    connectAppaGithubRepository({
      organizationId: org.id,
      userId: admin.id,
      source: {
        repo: "example/policies",
        ref: "main",
        path,
        interval: "1h",
        validationDirectory: "",
        githubPatId: null,
        githubAppConfigId,
        gitlabTokenId: null,
        selfService: true,
        selfServiceDirectory: "mcp",
        selfServiceAutoMerge: false,
      },
    });

  // No policy file at that path: the connection is refused and undone.
  await expect(connect("missing/appa.toml")).rejects.toMatchObject({
    statusCode: 400,
  });
  expect((await OpenAppaGithubSyncModel.find(org.id))?.interval).toBeNull();
  expect(await organizationGrant()).toBeUndefined();

  // The file is there: the pull works, and self-service is in force.
  await connect("appa.toml");
  expect(await organizationGrant()).toEqual({
    subject: { type: "organization", id: "*" },
    actions: ["read", "use"],
  });
});

test("self-service is opt-in: off, server rules are not read while the check is still posted; on reads the branch rules at once; the environment variable locks the setting; off again with the rule still in place names it; a move or a stop waits for its removal", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser();
  await makeMember(admin.id, org.id, { role: "admin" });
  const catalog = await InternalMcpCatalogModel.create(
    {
      name: "payments_api",
      serverType: "remote",
      serverUrl: "https://payments.example.com/mcp",
      scope: "org",
    },
    { organizationId: org.id },
  );
  await ToolModel.createToolIfNotExists({
    name: "payments_api__refund_payment",
    description: "refund_payment",
    parameters: {},
    catalogId: catalog.id,
  });
  await connectApp({ organizationId: org.id, selfService: false });
  serveRepository({ head: FIRST, files: { [FIRST]: { "appa.toml": RULES } } });
  const requiring = [
    {
      type: "required_status_checks",
      parameters: {
        strict_required_status_checks_policy: false,
        required_status_checks: [{ context: CHECK, integration_id: 123 }],
      },
      ruleset_id: 5,
      ruleset_source_type: "Repository",
      ruleset_source: "example/policies",
    },
  ];
  const rulesetUrl = "https://github.com/example/policies/rules/5";
  let rules: Array<Record<string, unknown>> = [];
  let pulls: Array<Record<string, unknown>> = [];
  const calls: string[] = [];
  const runs: Array<Record<string, unknown>> = [];
  server.use(
    http.get(`${REPO}/pulls`, () => {
      calls.push("GET pulls");
      return HttpResponse.json(pulls);
    }),
    http.get(`${REPO}/rules/branches/:branch`, ({ params }) => {
      calls.push(`GET rules ${params.branch}`);
      return HttpResponse.json(rules);
    }),
    http.get(`${REPO}/commits/:sha/check-runs`, () =>
      HttpResponse.json({ check_runs: [] }),
    ),
    http.post(`${REPO}/check-runs`, async ({ request }) => {
      runs.push((await request.json()) as Record<string, unknown>);
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
  );

  // Off: the sync keeps no ruleset, the registry shows no action, and the
  // Keeper's tools refuse. The minute's check still reads the pull requests:
  // every App source gets the policy check, self-service or not.
  await syncAppaGithubPolicy(org.id);
  expect(await getRepositoryProtection(org.id)).toBeNull();
  expect(calls).toEqual([]);
  await checkDueAppaGithubSyncs();
  expect(calls).toEqual(["GET pulls"]);
  calls.length = 0;
  expect(await getAppaSelfService(org.id)).toEqual({ enabled: false });
  expect((await getAppaGithubSync(org.id)).selfService).toEqual({
    enabled: false,
    setting: false,
    directory: "mcp",
  });
  await expect(
    getServerRules({
      organizationId: org.id,
      userId: admin.id,
      catalogId: catalog.id,
    }),
  ).rejects.toMatchObject({
    statusCode: 409,
    message: expect.stringContaining("MCP Guardrails Self-Service is off"),
  });

  // On: the branch rules are read at once, the ruleset to import is offered,
  // and the checks start. A pull is queued too, so the servers' files apply
  // now rather than at the next scheduled check.
  calls.length = 0;
  const syncTasks = async () =>
    (
      await db
        .select()
        .from(schema.tasksTable)
        .where(eq(schema.tasksTable.taskType, "openappa_github_sync"))
    ).filter(
      (task) =>
        (task.payload as { organizationId?: string }).organizationId === org.id,
    );
  await db
    .delete(schema.tasksTable)
    .where(eq(schema.tasksTable.taskType, "openappa_github_sync"));
  const on = await updateAppaGithubSync({
    organizationId: org.id,
    action: "self_service",
    enabled: true,
  });
  expect(await syncTasks()).toHaveLength(1);
  expect(on.selfService).toEqual({
    enabled: true,
    setting: true,
    directory: "mcp",
  });
  expect(calls).toEqual(["GET rules main"]);
  expect((await getRepositoryProtection(org.id))?.branchRules).toMatchObject({
    state: "missing",
    settingsUrl: "https://github.com/example/policies/settings/rules",
    ruleset: expect.objectContaining({ name: CHECK }),
  });
  expect(await getAppaSelfService(org.id)).toEqual({ enabled: true });
  await checkDueAppaGithubSyncs();
  expect(calls).toEqual(["GET rules main", "GET pulls"]);
  // The administrator imported it: the next sync finds it.
  rules = requiring;
  expect((await syncAndProtect(org.id))?.branchRules).toEqual({
    state: "active",
    url: rulesetUrl,
  });

  // An open pull request gets its verdict while on. A pull request GitHub
  // numbers not: the policy at its head is checked, and nothing judged.
  pulls = [{ head: { sha: SECOND } }];
  await checkDueAppaGithubSyncs();
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ head_sha: SECOND });
  expect(runs[0]?.conclusion).not.toBe("skipped");
  const verdict = runs[0]?.conclusion;

  // The environment variable, while set, decides, and the setting cannot
  // be edited; unset, the saved setting applies again.
  config.openappa.selfService = "disabled";
  try {
    expect((await getAppaGithubSync(org.id)).selfService).toMatchObject({
      enabled: false,
      setting: true,
      directory: "mcp",
      environment: {
        variable: "ARCHESTRA_OPENAPPA_SELF_SERVICE",
        value: "disabled",
      },
    });
    expect(await getAppaSelfService(org.id)).toEqual({ enabled: false });
    await expect(
      updateAppaGithubSync({
        organizationId: org.id,
        action: "self_service",
        enabled: false,
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("ARCHESTRA_OPENAPPA_SELF_SERVICE"),
    });
    // Off by the variable, with the rule still in place: Archestra cannot
    // take it off, so the next sync records it and the settings name it.
    // The check is posted on every pull request, self-service or not, so
    // the verdict that stands is not posted again.
    calls.length = 0;
    await syncAppaGithubPolicy(org.id);
    expect(calls).toEqual(["GET rules main"]);
    expect(await getRepositoryProtection(org.id)).toBeNull();
    expect((await getAppaGithubSync(org.id)).selfService).toMatchObject({
      enabled: false,
      leftoverRule: { checkName: CHECK, url: rulesetUrl },
    });
    await checkDueAppaGithubSyncs();
    expect(runs).toHaveLength(1);
    // The rule removed: nothing left to name.
    rules = [];
    calls.length = 0;
    await syncAppaGithubPolicy(org.id);
    expect(
      (await getAppaGithubSync(org.id)).selfService.leftoverRule,
    ).toBeUndefined();
    await checkDueAppaGithubSyncs();
    expect(calls).toEqual(["GET rules main", "GET pulls"]);
    config.openappa.selfService = "enabled";
    await OpenAppaGithubSyncModel.setSelfService(org.id, false);
    // On again: the verdict stands as it is.
    await checkDueAppaGithubSyncs();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ head_sha: SECOND, conclusion: verdict });
    expect((await getAppaGithubSync(org.id)).selfService).toMatchObject({
      enabled: true,
      setting: false,
    });
    expect(await getAppaSelfService(org.id)).toEqual({ enabled: true });
  } finally {
    delete config.openappa.selfService;
  }
  expect(await getAppaSelfService(org.id)).toEqual({ enabled: false });
  await OpenAppaGithubSyncModel.setSelfService(org.id, true);

  // Off again by the setting, with the rule back in place: named at once.
  // On again forgets it.
  rules = requiring;
  calls.length = 0;
  const off = await updateAppaGithubSync({
    organizationId: org.id,
    action: "self_service",
    enabled: false,
  });
  expect(off.selfService).toEqual({
    enabled: false,
    setting: false,
    directory: "mcp",
    leftoverRule: { checkName: CHECK, url: rulesetUrl },
  });
  expect(calls).toEqual(["GET rules main"]);
  expect(await getRepositoryProtection(org.id)).toBeNull();
  // Off, the recorded rule holds a stop the same way: nothing would post
  // the check it requires once the sync is gone.
  await expect(
    updateAppaGithubSync({ organizationId: org.id, action: "disconnect" }),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect((await OpenAppaGithubSyncModel.find(org.id))?.interval).toBe("1h");
  await updateAppaGithubSync({
    organizationId: org.id,
    action: "self_service",
    enabled: true,
  });
  expect(
    (await getAppaGithubSync(org.id)).selfService.leftoverRule,
  ).toBeUndefined();

  // Another branch of the same repository while the rule stands: refused,
  // since nothing would post the check on the branch left behind. The rule
  // removed, the move goes through; the same branch saved again asks nothing.
  const moved = {
    repo: "example/policies",
    path: "appa.toml",
    interval: "1h" as const,
    validationDirectory: "",
    githubPatId: null,
    githubAppConfigId:
      (await OpenAppaGithubSyncModel.find(org.id))?.githubAppConfigId ?? null,
    gitlabTokenId: null,
    selfService: true,
    selfServiceDirectory: "mcp",
    selfServiceAutoMerge: false,
  };
  await expect(
    configureAppaGithubSync({
      organizationId: org.id,
      userId: admin.id,
      source: { ...moved, ref: "policy-v2" },
    }),
  ).rejects.toMatchObject({
    statusCode: 409,
    message: expect.stringContaining(rulesetUrl),
  });
  expect((await OpenAppaGithubSyncModel.find(org.id))?.ref).toBe("main");
  // A move to another repository, or to a GitLab project, is refused
  // before anything is created there: no GitHub call but the rules' read.
  calls.length = 0;
  await expect(
    createAppaGithubRepository({
      organizationId: org.id,
      userId: admin.id,
      owner: "example",
      name: "other",
      githubAppConfigId: moved.githubAppConfigId ?? undefined,
      interval: "1h",
      existing: true,
      replace: true,
    }),
  ).rejects.toMatchObject({
    statusCode: 409,
    message: expect.stringContaining(rulesetUrl),
  });
  await expect(
    createAppaGithubRepository({
      organizationId: org.id,
      userId: admin.id,
      owner: "platform",
      name: "policy",
      gitlabTokenId: "11111111-1111-4111-8111-111111111111",
      interval: "1h",
      replace: true,
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(calls).toEqual(["GET rules main", "GET rules main"]);
  expect((await OpenAppaGithubSyncModel.find(org.id))?.repo).toBe(
    "example/policies",
  );
  rules = [];
  await configureAppaGithubSync({
    organizationId: org.id,
    userId: admin.id,
    source: { ...moved, ref: "policy-v2" },
  });
  expect((await OpenAppaGithubSyncModel.find(org.id))?.ref).toBe("policy-v2");
  calls.length = 0;
  await configureAppaGithubSync({
    organizationId: org.id,
    userId: admin.id,
    source: { ...moved, ref: "policy-v2" },
  });
  expect(calls).toEqual([]);

  // Stopping the sync waits for the rule's removal the same way.
  rules = requiring;
  await expect(
    updateAppaGithubSync({ organizationId: org.id, action: "disconnect" }),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect((await OpenAppaGithubSyncModel.find(org.id))?.interval).toBe("1h");
  rules = [];
  await updateAppaGithubSync({ organizationId: org.id, action: "disconnect" });
  expect((await OpenAppaGithubSyncModel.find(org.id))?.interval).toBeNull();
});

test("without the Checks permission the import waits, a rule already in place is reported as holding pull requests, and the grant makes it active", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const refuse = ["checks"];
  await connectApp({ organizationId: org.id, refuse });
  serveRepository({
    head: FIRST,
    files: { [FIRST]: { "appa.toml": RULES } },
  });
  let rules: Array<Record<string, unknown>> = [];
  server.use(
    http.get(`${REPO}/pulls`, () => HttpResponse.json([])),
    http.get(`${REPO}/rules/branches/main`, () => HttpResponse.json(rules)),
  );
  // A required check nobody posts would hold every pull request: the
  // import waits for the permission, the file ready all the same.
  expect((await syncAndProtect(org.id))?.branchRules).toEqual({
    state: "needs_permission",
    detail: expect.stringContaining("Checks (read and write)"),
    settingsUrl: "https://github.com/example/policies/settings/rules",
    ruleset: expect.objectContaining({ name: CHECK }),
  });

  rules = [
    {
      type: "required_status_checks",
      parameters: {
        strict_required_status_checks_policy: false,
        required_status_checks: [{ context: CHECK, integration_id: 123 }],
      },
      ruleset_id: 5,
      ruleset_source_type: "Repository",
      ruleset_source: "example/policies",
    },
  ];
  expect((await syncAndProtect(org.id))?.branchRules).toEqual({
    state: "active",
    url: "https://github.com/example/policies/rules/5",
    checkRule: "unposted",
    detail: expect.stringContaining("Checks (read and write)"),
  });

  refuse.length = 0;
  expect((await syncAndProtect(org.id))?.branchRules).toEqual({
    state: "active",
    url: "https://github.com/example/policies/rules/5",
  });
});

test("the policy check judges who asked for a pull request Archestra opened, reads the policy alone for one a person opened, and skips one that changes nothing it reads", async ({
  makeOrganization,
  makeUser,
  makeMember,
  makeTeam,
  makeTeamMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const payments = await makeTeam(org.id, admin.id, { name: "Payments" });
  const pat = await makeUser({ email: "pat@example.com" });
  await makeTeamMember(payments.id, pat.id);
  const sam = await makeUser({ email: "sam@example.com" });
  await makeMember(sam.id, org.id);
  const riley = await makeUser({ email: "riley@example.com" });
  await makeMember(riley.id, org.id);
  const servers = [
    { name: "payments_api", grant: { type: "team", id: payments.id } },
    { name: "helpdesk", grant: { type: "user", id: sam.id } },
  ] as const;
  for (const { name, grant } of servers) {
    const catalog = await InternalMcpCatalogModel.create(
      {
        name,
        serverType: "remote",
        serverUrl: `https://${name}.example.com/mcp`,
        scope: "org",
      },
      {
        organizationId: org.id,
        initialPermissionGrants: [
          { subject: { ...grant }, actions: ["read", "use", "update"] },
          {
            subject: { type: "organization", id: "*" },
            actions: ["read", "use"],
          },
        ],
      },
    );
    await ToolModel.createToolIfNotExists({
      name: `${name}__read`,
      description: "read",
      parameters: {},
      catalogId: catalog.id,
    });
  }
  await connectApp({ organizationId: org.id });
  const root = `include = ["mcp/*.toml"]\n${RULES}`;
  const results = Object.fromEntries(
    [1, 2, 3, 4, 5, 6].map((number) => [number, String(number).repeat(40)]),
  ) as Record<number, string>;
  serveRepository({
    head: FIRST,
    files: {
      [FIRST]: { "appa.toml": root, "mcp/payments_api.toml": REFUNDS },
      // Every result is a valid policy: only who asked tells them apart.
      ...Object.fromEntries(
        Object.values(results).map((sha) => [
          sha,
          { "appa.toml": root, "mcp/payments_api.toml": INVOICES },
        ]),
      ),
    },
  });
  await syncAppaGithubPolicy(org.id);

  const bot = { id: 900, login: "acme-guardrails[bot]", type: "Bot" };
  // A commit the App made through its API: GitHub signed it, the App is its
  // author, and the committer is the App or GitHub's web-flow (Contents API).
  const signed = (email: string, sha: string, committer = bot.login) => ({
    sha,
    commit: {
      message: `Guardrails rules for Payments API\n\nRequested-by: ${email}`,
      verification: { verified: true, reason: "valid" },
    },
    author: bot,
    committer: {
      login: committer,
      type: committer === bot.login ? "Bot" : "User",
    },
  });
  const pulls: Record<
    number,
    { user: typeof bot; files: string[]; commits: unknown[] }
  > = {
    // Opened by the App for Pat, an editor of Payments API.
    1: {
      user: bot,
      files: ["mcp/payments_api.toml"],
      commits: [signed(pat.email, results[1] as string, "web-flow")],
    },
    // Opened by the App for Sam, who may not edit Payments API.
    2: {
      user: bot,
      files: ["mcp/payments_api.toml"],
      commits: [signed(sam.email, results[2] as string)],
    },
    // The App's branch, with a commit someone else pushed.
    3: {
      user: bot,
      files: ["mcp/payments_api.toml"],
      commits: [
        signed(pat.email, "c".repeat(40)),
        {
          sha: results[3],
          commit: {
            message: `Also mine\n\nRequested-by: ${pat.email}`,
            verification: { verified: false, reason: "unsigned" },
          },
          author: { login: "mallory", type: "User" },
          committer: { login: "mallory", type: "User" },
        },
      ],
    },
    // Opened by a person on GitHub, changing the policy file: GitHub's own
    // permissions and reviews decide; the policy alone is checked.
    4: {
      user: { id: 1004, login: "riley-gh", type: "User" },
      files: ["appa.toml"],
      commits: [],
    },
    // Opened by a person on GitHub, changing a server file: the same.
    5: {
      user: { id: 1002, login: "sam-gh", type: "User" },
      files: ["mcp/helpdesk.toml"],
      commits: [],
    },
    // Changing nothing Git sync reads: skipped, not held.
    6: {
      user: { id: 1004, login: "riley-gh", type: "User" },
      files: ["README.md", ".github/workflows/validate.yml"],
      commits: [],
    },
  };
  const runs: Array<{
    head_sha: string;
    conclusion: string;
    output: { title: string; summary: string };
  }> = [];
  server.use(
    http.get("https://api.github.com/app", () =>
      HttpResponse.json({ slug: "acme-guardrails", name: "Policy App" }),
    ),
    http.get(`${REPO}/pulls`, () =>
      HttpResponse.json(
        Object.entries(pulls).map(([number, pull]) => ({
          number: Number(number),
          head: { sha: results[Number(number)] },
          merge_commit_sha: null,
          user: pull.user,
        })),
      ),
    ),
    http.get(`${REPO}/pulls/:number/files`, ({ params }) =>
      HttpResponse.json(
        pulls[Number(params.number)]?.files.map((filename) => ({ filename })),
      ),
    ),
    http.get(`${REPO}/pulls/:number/commits`, ({ params }) =>
      HttpResponse.json(pulls[Number(params.number)]?.commits),
    ),
    http.post(`${REPO}/check-runs`, async ({ request }) => {
      runs.push((await request.json()) as (typeof runs)[number]);
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
  );
  await checkDueAppaGithubSyncs();
  const posted = Object.fromEntries(
    runs.map((run) => [
      run.head_sha,
      { conclusion: run.conclusion, ...run.output },
    ]),
  );
  expect(posted[results[1] as string]).toMatchObject({ conclusion: "success" });
  expect(posted[results[2] as string]).toEqual({
    conclusion: "failure",
    title: "The requester may not change these rules",
    summary:
      "sam@example.com may not change mcp/payments_api.toml: that takes edit access to the MCP server payments_api in the MCP registry.",
  });
  expect(posted[results[3] as string]).toMatchObject({
    conclusion: "failure",
    title: "Could not tell who asked for this change",
    summary: expect.stringContaining("commits Archestra did not make"),
  });
  // A person's pull request is the repository's business: the policy alone is checked.
  expect(posted[results[4] as string]).toMatchObject({
    conclusion: "success",
    title: "Git sync would accept this policy",
  });
  expect(posted[results[5] as string]).toMatchObject({
    conclusion: "success",
  });
  expect(posted[results[6] as string]).toMatchObject({
    conclusion: "skipped",
    title: "No policy files changed",
  });
  expect(runs).toHaveLength(6);
  // Nothing moved: nothing is posted again.
  await checkDueAppaGithubSyncs();
  expect(runs).toHaveLength(6);
});

test("under white-labeling, a server named like the built-in tools' default name has no rules file either", () => {
  const fullWhiteLabeling = config.enterpriseFeatures.fullWhiteLabeling;
  config.enterpriseFeatures.fullWhiteLabeling = true;
  archestraMcpBranding.syncFromOrganization({
    appName: "Acme Hub",
    iconLogo: null,
  });
  try {
    expect(archestraMcpBranding.serverName).not.toBe("archestra");
    const catalog = { id: "legacy-catalog", name: "Archestra" };
    expect(
      rulesFileRefusal({
        catalog,
        tools: ["archestra__custom"],
        prefixes: {
          byCatalog: new Map([[catalog.id, new Set(["archestra"])]]),
          byPrefix: new Map([["archestra", new Set([catalog.id])]]),
          conflicting: new Set(),
        },
      }),
    ).toContain("of the built-in");
  } finally {
    config.enterpriseFeatures.fullWhiteLabeling = fullWhiteLabeling;
    archestraMcpBranding.syncFromOrganization(null);
  }
});

test("the policy check asks for edit access to each shared server a rules file governs; a member's personal copy changes nothing", async ({
  makeOrganization,
  makeUser,
  makeMember,
  makeTeam,
  makeTeamMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const payments = await makeTeam(org.id, admin.id, { name: "Payments" });
  const billing = await makeTeam(org.id, admin.id, { name: "Billing" });
  const pat = await makeUser({ email: "pat@example.com" });
  await makeTeamMember(payments.id, pat.id);
  await makeTeamMember(billing.id, pat.id);
  const bea = await makeUser({ email: "bea@example.com" });
  await makeTeamMember(payments.id, bea.id);
  const cody = await makeUser({ email: "cody@example.com" });
  await makeMember(cody.id, org.id);
  // Every member may open Payments API in the registry; payments_api only
  // its team's members.
  const servers = [
    { name: "payments_api", scope: "org", editors: payments.id, open: false },
    { name: "Payments API", scope: "org", editors: billing.id, open: true },
    // Cody's personal copy: it follows the file, and gates nothing.
    { name: "payments_api", scope: "personal", editors: null, open: false },
  ] as const;
  for (const { name, scope, editors, open } of servers) {
    const catalog = await InternalMcpCatalogModel.create(
      {
        name,
        serverType: "remote",
        serverUrl: "https://payments.example.com/mcp",
        scope,
      },
      {
        organizationId: org.id,
        authorId: editors ? admin.id : cody.id,
        initialPermissionGrants: editors
          ? [
              {
                subject: { type: "team", id: editors },
                actions: ["read", "use", "update"],
              },
              ...(open
                ? [
                    {
                      subject: {
                        type: "organization" as const,
                        id: "*" as const,
                      },
                      actions: ["read" as const, "use" as const],
                    },
                  ]
                : []),
            ]
          : undefined,
      },
    );
    await ToolModel.createToolIfNotExists({
      name: "payments_api__refund_payment",
      description: "refund_payment",
      parameters: {},
      catalogId: catalog.id,
    });
  }
  await connectApp({ organizationId: org.id });
  const root = `include = ["mcp/*.toml"]\n${RULES}`;
  // A catalog from before the API refused the built-in tools' name, which
  // Pat may edit: a file for its prefix stays the policy's own matter.
  const builtIn = archestraMcpBranding.serverName;
  const legacy = await InternalMcpCatalogModel.create(
    {
      name: builtIn,
      serverType: "remote",
      serverUrl: "https://legacy.example.com/mcp",
      scope: "org",
    },
    {
      organizationId: org.id,
      authorId: admin.id,
      initialPermissionGrants: [
        {
          subject: { type: "team", id: payments.id },
          actions: ["read", "use", "update"],
        },
      ],
    },
  );
  await ToolModel.createToolIfNotExists({
    name: `${builtIn}__custom`,
    description: "custom",
    parameters: {},
    catalogId: legacy.id,
  });
  const results = {
    1: "a".repeat(40),
    2: "b".repeat(40),
    3: "c".repeat(40),
    4: "d".repeat(40),
  };
  serveRepository({
    head: FIRST,
    files: {
      [FIRST]: { "appa.toml": root, "mcp/payments_api.toml": REFUNDS },
      ...Object.fromEntries(
        Object.values(results).map((sha) => [
          sha,
          { "appa.toml": root, "mcp/payments_api.toml": INVOICES },
        ]),
      ),
    },
  });
  await syncAppaGithubPolicy(org.id);

  const bot = { id: 900, login: "acme-guardrails[bot]", type: "Bot" };
  const signed = (email: string, sha: string) => ({
    sha,
    commit: {
      message: `Guardrails rules for payments_api\n\nRequested-by: ${email}`,
      verification: { verified: true, reason: "valid" },
    },
    author: bot,
    committer: { login: bot.login, type: "Bot" },
  });
  // Opened by the App for Pat, who may edit both shared servers; for Bea,
  // who may edit payments_api only; and for Cody, who owns only the copy.
  // Everyone who reads the repository reads a check's summary, so it names
  // only the servers the requester may open in the registry.
  const requesters = {
    1: pat.email,
    2: bea.email,
    3: cody.email,
    4: pat.email,
  };
  const runs: Array<{
    head_sha: string;
    conclusion: string;
    output: { title: string; summary: string };
  }> = [];
  server.use(
    http.get(`${REPO}/pulls`, () =>
      HttpResponse.json(
        Object.entries(results).map(([number, sha]) => ({
          number: Number(number),
          head: { sha },
          merge_commit_sha: null,
          user: bot,
        })),
      ),
    ),
    http.get(`${REPO}/pulls/:number/files`, ({ params }) =>
      HttpResponse.json([
        {
          filename:
            Number(params.number) === 4
              ? `mcp/${builtIn}.toml`
              : "mcp/payments_api.toml",
        },
      ]),
    ),
    http.get(`${REPO}/pulls/:number/commits`, ({ params }) => {
      const number = Number(params.number) as keyof typeof results;
      return HttpResponse.json([signed(requesters[number], results[number])]);
    }),
    http.post(`${REPO}/check-runs`, async ({ request }) => {
      runs.push((await request.json()) as (typeof runs)[number]);
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
  );
  await checkDueAppaGithubSyncs();
  const posted = Object.fromEntries(
    runs.map((run) => [
      run.head_sha,
      { conclusion: run.conclusion, ...run.output },
    ]),
  );
  expect(posted[results[1]]).toMatchObject({ conclusion: "success" });
  expect(posted[results[2]]).toEqual({
    conclusion: "failure",
    title: "The requester may not change these rules",
    summary:
      "bea@example.com may not change mcp/payments_api.toml: that takes edit access to the MCP server Payments API in the MCP registry.",
  });
  expect(posted[results[3]]).toEqual({
    conclusion: "failure",
    title: "The requester may not change these rules",
    summary:
      "cody@example.com may not change mcp/payments_api.toml: that takes edit access to the MCP servers Payments API and an MCP server they cannot see in the MCP registry.",
  });
  expect(posted[results[4]]).toEqual({
    conclusion: "failure",
    title: "The requester may not change the policy",
    summary: `pat@example.com may not change mcp/${builtIn}.toml: that takes the guardrailsPolicy:update permission.`,
  });
});

/**
 * A repository with open pull requests for the auto-merge tests: each names
 * its head branch, opener, files and commits; the merges GitHub was asked
 * for, and the branches deleted, are recorded.
 */
async function serveAutoMergeRepository(params: {
  organizationId: string;
  requester: string;
  /** A second self-served pull request whose check passes too. */
  another?: boolean;
  /**
   * List each pull request with a test-merge commit, as GitHub does, and
   * make a new one after every merge it is asked for, as GitHub does after a
   * refused merge. The new commit holds the pull request's files.
   */
  testMerges?: boolean;
  /** The repository files update Archestra's sync opens, as pull request 6. */
  filesUpdate?: boolean;
  /** A setup pull request an earlier version opened, as pull request 7. */
  setupPull?: boolean;
  /**
   * A setup pull request this version opened, naming who connected, with
   * the include added onto its branch, as pull request 7.
   */
  setupPullWithInclude?: boolean;
  /** The include pull request a sync opened, with no requester, as pull request 4. */
  includeFromSync?: boolean;
  /** A policy change the APPA Keeper opened for the requester, as pull request 8. */
  policyChange?: boolean;
  /**
   * A bundled battery attached to the Payments API's tools, opened for the
   * requester on that server's branch, as pull request 9. With `more`, the
   * pull request changes that much more of the policy file; with `validation`,
   * it adds that file to the validations.
   */
  batteryChange?: boolean | { more?: string; validation?: string };
  /** Permissions the installation does not grant. */
  refuse?: string[];
}) {
  await connectApp({
    organizationId: params.organizationId,
    ...(params.refuse ? { refuse: params.refuse } : {}),
  });
  const root = `include = ["mcp/*.toml"]\n${RULES}`;
  const results = Object.fromEntries(
    [1, 2, 3, 4, 5].map((number) => [number, String(number + 4).repeat(40)]),
  ) as Record<number, string>;
  const repo: { head: string; files: Record<string, Record<string, string>> } =
    {
      head: FIRST,
      files: {
        [FIRST]: { "appa.toml": root, "mcp/payments_api.toml": REFUNDS },
        [results[1] as string]: {
          "appa.toml": root,
          "mcp/payments_api.toml": INVOICES,
        },
        // Rules for another server's tools: the policy check fails.
        [results[2] as string]: {
          "appa.toml": root,
          "mcp/payments_api.toml": `${REFUNDS}\n[[policy.tool]]\nname = "helpdesk__close_ticket"\ndelta = {}\n`,
        },
        [results[3] as string]: {
          "appa.toml": root,
          "mcp/payments_api.toml": INVOICES,
        },
        [results[4] as string]: { "appa.toml": root },
        [results[5] as string]: {
          "appa.toml": root,
          "mcp/payments_api.toml": INVOICES,
        },
      },
    };
  serveRepository(repo);
  await syncAppaGithubPolicy(params.organizationId);
  const bot = { id: 900, login: "acme-guardrails[bot]", type: "Bot" };
  const signed = (sha: string) => ({
    sha,
    commit: {
      message: `Guardrails rules for Payments API\n\nRequested-by: ${params.requester}`,
      verification: { verified: true, reason: "valid" },
    },
    author: bot,
    committer: { login: "web-flow", type: "User" },
  });
  const pulls: Record<
    number,
    {
      ref: string;
      user: { id: number; login: string; type: string };
      files: string[];
      commits: unknown[];
    }
  > = {
    // Self-served: the App opened it on a server rules branch.
    1: {
      ref: "archestra/openappa-server-payments_api-0a1b2c3d",
      user: bot,
      files: ["mcp/payments_api.toml"],
      commits: [signed(results[1] as string)],
    },
    // Self-served, but its check fails.
    2: {
      ref: "archestra/openappa-server-payments_api-4e5f6a7b",
      user: bot,
      files: ["mcp/payments_api.toml"],
      commits: [signed(results[2] as string)],
    },
    // A person opened it: theirs to merge.
    3: {
      ref: "riley/payments-rules",
      user: { id: 1004, login: "riley-gh", type: "User" },
      files: ["mcp/payments_api.toml"],
      commits: [],
    },
    // The pull request that includes the servers' folder: the policy file.
    4: {
      ref: "archestra/openappa-self-service",
      user: bot,
      files: ["appa.toml"],
      commits: [
        params.includeFromSync
          ? {
              sha: results[4],
              commit: {
                message: "Include each MCP server's Guardrails rules file",
                verification: { verified: true, reason: "valid" },
              },
              author: bot,
              committer: { login: "web-flow", type: "User" },
            }
          : signed(results[4] as string),
      ],
    },
  };
  if (params.filesUpdate) {
    // No requester: sync opens it on its own, with the template's files.
    results[6] = "ab".repeat(20);
    repo.files[results[6]] = repo.files[FIRST] ?? {};
    pulls[6] = {
      ref: "archestra/openappa-template",
      user: bot,
      files: ["README.md", "traces/README.md"],
      commits: [
        {
          sha: results[6],
          commit: {
            message: "Update the OpenAPPA policy repository files",
            verification: { verified: true, reason: "valid" },
          },
          author: bot,
          committer: { login: "web-flow", type: "User" },
        },
      ],
    };
  }
  if (params.setupPull || params.setupPullWithInclude) {
    results[7] = "cd".repeat(20);
    repo.files[results[7]] = repo.files[FIRST] ?? {};
    const appCommit = (sha: string, message: string) => ({
      sha,
      commit: { message, verification: { verified: true, reason: "valid" } },
      author: bot,
      committer: { login: "web-flow", type: "User" },
    });
    pulls[7] = {
      ref: "archestra/openappa-setup-0a32964f-f7bb-4102-96d3-4caa3b0bf3d4",
      user: bot,
      files: ["appa.toml"],
      commits: params.setupPullWithInclude
        ? [
            appCommit(
              "ef".repeat(20),
              `Seed current OpenAPPA policy\n\nRequested-by: ${params.requester}`,
            ),
            appCommit(
              results[7],
              `Include each MCP server's Guardrails rules file\n\nRequested-by: ${params.requester}`,
            ),
          ]
        : // Opened by an earlier version, before setup named who asked for it.
          [appCommit(results[7], "Seed current OpenAPPA policy")],
    };
  }
  if (params.policyChange) {
    results[8] = "98".repeat(20);
    repo.files[results[8]] = {
      ...(repo.files[FIRST] ?? {}),
      "appa.toml": `# Reviewed in the APPA Keeper.\n${root}`,
    };
    pulls[8] = {
      ref: "archestra/openappa-0a32964f-f7bb-4102-96d3-4caa3b0bf3d4",
      user: bot,
      files: ["appa.toml"],
      commits: [
        {
          sha: results[8],
          commit: {
            message: `Update OpenAPPA policy\n\nRequested-by: ${params.requester}`,
            verification: { verified: true, reason: "valid" },
          },
          author: bot,
          committer: { login: "web-flow", type: "User" },
        },
      ],
    };
  }
  if (params.batteryChange) {
    const { more = "", validation } =
      params.batteryChange === true
        ? {}
        : (params.batteryChange as { more?: string; validation?: string });
    const added: Record<string, string> =
      validation === undefined ? {} : { [BATTERY_VALIDATION]: validation };
    results[9] = "9a".repeat(20);
    repo.files[results[9]] = {
      ...(repo.files[FIRST] ?? {}),
      ...added,
      "appa.toml": `${root.replace(
        'include = ["mcp/*.toml"]',
        'include = ["mcp/*.toml", "batteries/microsoft-learn/appa.toml"]',
      )}\n[aliases.mcp]\nmicrosoft-learn = ["payments_api"]\n${more}`,
    };
    pulls[9] = {
      ref: "archestra/openappa-server-payments_api-9c8d7e6f",
      user: bot,
      files: ["appa.toml", ...Object.keys(added)],
      commits: [
        {
          sha: results[9],
          commit: {
            message: `Attach the microsoft-learn battery to Payments API\n\nRequested-by: ${params.requester}`,
            verification: { verified: true, reason: "valid" },
          },
          author: bot,
          committer: { login: "web-flow", type: "User" },
        },
      ],
    };
    // GitHub gives the repository's files, and a comparison of its commits,
    // only to a token minted for its contents.
    const contents = (request: Request) =>
      (request.headers.get("authorization") ?? "").includes("contents");
    const refused = () =>
      HttpResponse.json(
        { message: "Resource not accessible by integration" },
        { status: 403 },
      );
    server.use(
      http.get(`${REPO}/compare/:range`, ({ request }) =>
        contents(request)
          ? HttpResponse.json({ merge_base_commit: { sha: FIRST } })
          : refused(),
      ),
      http.get(
        ({ request }) =>
          request.url.startsWith(`${REPO}/contents/`) && !contents(request),
        refused,
      ),
    );
  }
  if (params.another)
    pulls[5] = {
      ref: "archestra/openappa-server-payments_api-5e6f7a8b",
      user: bot,
      files: ["mcp/payments_api.toml"],
      commits: [signed(results[5] as string)],
    };
  const runs: Array<{ head_sha: string; conclusion: string }> = [];
  const merges: Array<{ number: number; sha: string; merge_method: string }> =
    [];
  const deleted: string[] = [];
  const merge: { status: number; message?: string } = { status: 200 };
  /** Checks besides this deployment's on a head, as GitHub lists them. */
  const otherChecks: Record<
    string,
    Array<{ name: string; status: string; conclusion: string | null }>
  > = {};
  /** GitHub's merge state for a pull request; clean unless set. */
  const mergeableStates: Record<number, string> = {};
  /** When a pull request opened; an hour ago unless set. */
  const openedAt: Record<number, number> = {};
  /** Whether a pull request is a draft; none is unless set. */
  const drafts: Record<number, boolean> = {};
  /** When this deployment's check completed on a head; now unless set. */
  const checkCompletedAt: Record<string, number> = {};
  /** How many check runs GitHub counts on a head, where it differs from those listed. */
  const checkTotals: Record<string, number> = {};
  /** Each pull request's test-merge commit, while `testMerges` is on. */
  const testMerge: Record<number, string> = {};
  const nextTestMerge = (number: number) => {
    const sha = createHash("sha1")
      .update(`${number}:${Object.keys(repo.files).length}`)
      .digest("hex");
    repo.files[sha] = repo.files[results[number] as string] ?? {};
    testMerge[number] = sha;
  };
  if (params.testMerges)
    for (const number of Object.keys(pulls)) nextTestMerge(Number(number));
  /** What one pull request's merge answers, where it differs from the rest. */
  const mergeStatuses: Record<number, number> = {};
  /** How each pull request answers when read on its own. */
  const pullStates: Record<number, { state: string; merged: boolean }> = {};
  /** Whether GitHub has a pull request's diff yet; it has unless told otherwise. */
  const filesReady: Record<number, boolean> = {};
  server.use(
    http.get(`${REPO}/pulls/:number`, ({ params }) =>
      HttpResponse.json({
        number: Number(params.number),
        html_url: `https://github.com/example/policies/pull/${params.number}`,
        head: {
          sha: results[Number(params.number)],
          ref: pulls[Number(params.number)]?.ref,
        },
        changed_files: pulls[Number(params.number)]?.files.length ?? 0,
        mergeable_state: mergeableStates[Number(params.number)] ?? "clean",
        draft: drafts[Number(params.number)] ?? false,
        base: { ref: "main" },
        created_at: new Date(
          openedAt[Number(params.number)] ?? Date.now() - 3_600_000,
        ).toISOString(),
        ...(pullStates[Number(params.number)] ?? {
          state: "open",
          merged: false,
        }),
      }),
    ),
    http.get("https://api.github.com/app", () =>
      HttpResponse.json({ slug: "acme-guardrails", name: "Policy App" }),
    ),
    // Merge commits are off here: squash is the method the App picks.
    http.get(REPO, () =>
      HttpResponse.json({
        default_branch: "main",
        allow_merge_commit: false,
        allow_squash_merge: true,
        allow_rebase_merge: true,
      }),
    ),
    http.get(`${REPO}/pulls`, () =>
      HttpResponse.json(
        Object.entries(pulls).map(([number, pull]) => ({
          number: Number(number),
          head: { sha: results[Number(number)], ref: pull.ref },
          merge_commit_sha: testMerge[Number(number)] ?? null,
          created_at: new Date(
            openedAt[Number(number)] ?? Date.now() - 3_600_000,
          ).toISOString(),
          user: pull.user,
        })),
      ),
    ),
    http.get(`${REPO}/pulls/:number/files`, ({ params }) =>
      HttpResponse.json(
        filesReady[Number(params.number)] === false
          ? []
          : pulls[Number(params.number)]?.files.map((filename) => ({
              filename,
            })),
      ),
    ),
    http.get(`${REPO}/pulls/:number/commits`, ({ params }) =>
      HttpResponse.json(pulls[Number(params.number)]?.commits),
    ),
    http.post(`${REPO}/check-runs`, async ({ request }) => {
      runs.push((await request.json()) as (typeof runs)[number]);
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
    // Every check on a head, a page at a time: this deployment's, and the
    // repository's own.
    http.get(`${REPO}/commits/:sha/check-runs`, ({ params, request }) => {
      const all = [
        ...runs
          .filter((run) => run.head_sha === params.sha)
          .map((run) => ({
            name: CHECK,
            status: "completed",
            conclusion: run.conclusion,
            completed_at: new Date(
              checkCompletedAt[params.sha as string] ?? Date.now(),
            ).toISOString(),
          })),
        ...(otherChecks[params.sha as string] ?? []),
      ];
      const query = new URL(request.url).searchParams;
      const perPage = Number(query.get("per_page") ?? 30);
      const page = Number(query.get("page") ?? 1);
      return HttpResponse.json({
        total_count: checkTotals[params.sha as string] ?? all.length,
        check_runs: all.slice((page - 1) * perPage, page * perPage),
      });
    }),
    http.put(`${REPO}/pulls/:number/merge`, async ({ params, request }) => {
      merges.push({
        number: Number(params.number),
        ...((await request.json()) as { sha: string; merge_method: string }),
      });
      const status = mergeStatuses[Number(params.number)] ?? merge.status;
      if (params.testMerges) nextTestMerge(Number(params.number));
      return status === 200
        ? HttpResponse.json({ merged: true, sha: "f".repeat(40) })
        : HttpResponse.json(
            { message: merge.message ?? "Repository rule violations found" },
            { status },
          );
    }),
    http.delete(`${REPO}/git/refs/heads/archestra/:branch`, ({ params }) => {
      deleted.push(`archestra/${params.branch}`);
      return new HttpResponse(null, { status: 204 });
    }),
  );
  return {
    results,
    runs,
    merges,
    deleted,
    merge,
    otherChecks,
    mergeableStates,
    openedAt,
    drafts,
    checkTotals,
    checkCompletedAt,
    mergeStatuses,
    repo,
    pullStates,
    filesReady,
  };
}

/** The queued pulls of the organization's Git sync. */
async function queuedSyncs() {
  return db
    .select()
    .from(schema.tasksTable)
    .where(eq(schema.tasksTable.taskType, "openappa_github_sync"));
}

test("with auto-merge on, a self-served pull request whose check passes is merged at its head and a pull is queued; a failing one, a person's, the include pull request and any while auto-merge is off are left for people", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const { results, runs, merges, deleted } = await serveAutoMergeRepository({
    organizationId: org.id,
    requester: admin.email,
  });

  // Off by default: every check is posted, nothing is merged.
  await checkDueAppaGithubSyncs();
  expect(
    Object.fromEntries(runs.map((run) => [run.head_sha, run.conclusion])),
  ).toEqual({
    [results[1] as string]: "success",
    [results[2] as string]: "failure",
    [results[3] as string]: "success",
    [results[4] as string]: "success",
  });
  expect(merges).toEqual([]);

  const status = await updateAppaGithubSync({
    organizationId: org.id,
    action: "self_service_auto_merge",
    enabled: true,
  });
  expect(status.autoMerge).toEqual({
    enabled: true,
    setting: true,
  });
  await db
    .delete(schema.tasksTable)
    .where(eq(schema.tasksTable.taskType, "openappa_github_sync"));

  // On, the passing self-served pull request merges at the head its check
  // read, with the method the repository allows; the others stay open.
  await checkDueAppaGithubSyncs();
  expect(merges).toEqual([
    { number: 1, sha: results[1], merge_method: "squash" },
  ]);
  expect(deleted).toEqual(["archestra/openappa-server-payments_api-0a1b2c3d"]);
  // A pull applies the merge at once.
  expect(await queuedSyncs()).toHaveLength(1);
  // The checks stood: nothing was posted again.
  expect(runs).toHaveLength(4);

  // Turned off again, nothing more is merged.
  await updateAppaGithubSync({
    organizationId: org.id,
    action: "self_service_auto_merge",
    enabled: false,
  });
  await checkDueAppaGithubSyncs();
  expect(merges).toHaveLength(1);

  // The environment variable decides over the saved setting, either way.
  config.openappa.selfServiceAutoMerge = "enabled";
  try {
    await checkDueAppaGithubSyncs();
    expect(merges).toHaveLength(2);
    await OpenAppaGithubSyncModel.setSelfServiceAutoMerge(org.id, true);
    config.openappa.selfServiceAutoMerge = "disabled";
    await checkDueAppaGithubSyncs();
    expect(merges).toHaveLength(2);
  } finally {
    delete config.openappa.selfServiceAutoMerge;
  }

  // Auto-merge is the repository's setting, not self-service's: turning
  // self-service off and on again leaves it as it was.
  await updateAppaGithubSync({
    organizationId: org.id,
    action: "self_service",
    enabled: false,
  });
  await updateAppaGithubSync({
    organizationId: org.id,
    action: "self_service",
    enabled: true,
  });
  expect((await getAppaGithubSync(org.id)).autoMerge).toEqual({
    enabled: true,
    setting: true,
  });
});

test("with auto-merge on, a policy pull request the APPA Keeper opened merges by itself once its check passes, with self-service off; one for a member who may not update guardrails is refused and left open", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const { results, runs, merges, deleted } = await serveAutoMergeRepository({
    organizationId: org.id,
    requester: admin.email,
    policyChange: true,
  });
  await updateAppaGithubSync({
    organizationId: org.id,
    action: "self_service",
    enabled: false,
  });
  // Auto-merge takes a GitHub App source that syncs, not self-service.
  await updateAppaGithubSync({
    organizationId: org.id,
    action: "self_service_auto_merge",
    enabled: true,
  });
  await db
    .delete(schema.tasksTable)
    .where(eq(schema.tasksTable.taskType, "openappa_github_sync"));

  await checkDueAppaGithubSyncs();
  expect(runs.find((run) => run.head_sha === results[8])?.conclusion).toBe(
    "success",
  );
  expect(merges).toContainEqual({
    number: 8,
    sha: results[8],
    merge_method: "squash",
  });
  expect(deleted).toContain(
    "archestra/openappa-0a32964f-f7bb-4102-96d3-4caa3b0bf3d4",
  );
  expect(await queuedSyncs()).toHaveLength(1);
});

test("following a policy pull request reads the APPA Keeper's phase by phase, and leaves a setup pull request to the plain status", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  await serveAutoMergeRepository({
    organizationId: org.id,
    requester: admin.email,
    policyChange: true,
    setupPull: true,
  });
  const follow = (number: number) =>
    followPolicyChangeStatus({
      organizationId: org.id,
      userId: admin.id,
      number,
    });
  expect(await follow(8)).toMatchObject({ phase: expect.any(String) });
  // archestra/openappa-setup-…: not a policy change, so no 404 either.
  expect(await follow(7)).toBeNull();
});

test("a policy pull request the APPA Keeper opened for a member without the permission to update guardrails fails its check and is not merged", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const member = await makeUser({ email: "member@example.com" });
  await makeMember(member.id, org.id, { role: "member" });
  const { results, runs, merges } = await serveAutoMergeRepository({
    organizationId: org.id,
    requester: member.email,
    policyChange: true,
  });
  await updateAppaGithubSync({
    organizationId: org.id,
    action: "self_service_auto_merge",
    enabled: true,
  });
  await checkDueAppaGithubSyncs();
  expect(runs.find((run) => run.head_sha === results[8])?.conclusion).toBe(
    "failure",
  );
  expect(merges.map((entry) => entry.number)).not.toContain(8);
});

/** An organization with a server one member may edit and another only open. */
async function batteryOwners(fixtures: {
  makeOrganization: () => Promise<{ id: string }>;
  makeUser: (user: { email: string }) => Promise<{ id: string; email: string }>;
  makeMember: (
    userId: string,
    organizationId: string,
    member: { role: "member" },
  ) => Promise<unknown>;
}) {
  const org = await fixtures.makeOrganization();
  const tag = randomUUID().slice(0, 8);
  const editor = await fixtures.makeUser({
    email: `editor-${tag}@example.com`,
  });
  await fixtures.makeMember(editor.id, org.id, { role: "member" });
  const reader = await fixtures.makeUser({
    email: `reader-${tag}@example.com`,
  });
  await fixtures.makeMember(reader.id, org.id, { role: "member" });
  const catalog = await InternalMcpCatalogModel.create(
    {
      name: "payments_api",
      serverType: "remote",
      serverUrl: "https://payments.example.com/mcp",
      scope: "org",
    },
    {
      organizationId: org.id,
      initialPermissionGrants: [
        {
          subject: { type: "user", id: editor.id },
          actions: ["read", "use", "update"],
        },
        {
          subject: { type: "user", id: reader.id },
          actions: ["read", "use"],
        },
      ],
    },
  );
  await ToolModel.createToolIfNotExists({
    name: "payments_api__refund_payment",
    description: "refund",
    parameters: {},
    catalogId: catalog.id,
  });
  /** The battery pull request's check and whether the App merged it. */
  const checked = async (params: {
    requester: string;
    batteryChange: boolean | { more?: string; validation?: string };
  }) => {
    const { results, runs, merges } = await serveAutoMergeRepository({
      organizationId: org.id,
      ...params,
    });
    await updateAppaGithubSync({
      organizationId: org.id,
      action: "self_service_auto_merge",
      enabled: true,
    });
    await checkDueAppaGithubSyncs();
    return {
      run: runs.find((run) => run.head_sha === results[9]) as
        | { conclusion: string; output?: { summary?: string } }
        | undefined,
      merged: merges.some((entry) => entry.number === 9),
    };
  };
  return { editor, reader, checked };
}

test("with self-service and auto-merge on, a battery change the APPA Keeper opened for a server's editor passes its check and merges, though they may not update guardrails", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const { editor, checked } = await batteryOwners({
    makeOrganization,
    makeUser,
    makeMember,
  });
  // The check reads the policy file before and after with a token for the
  // repository's contents, which the check's own token is refused.
  expect(
    await checked({ requester: editor.email, batteryChange: true }),
  ).toMatchObject({ run: { conclusion: "success" }, merged: true });
});

test("a battery change opened for a member who may not edit the server fails its check and is not merged", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const { reader, checked } = await batteryOwners({
    makeOrganization,
    makeUser,
    makeMember,
  });
  expect(
    await checked({ requester: reader.email, batteryChange: true }),
  ).toMatchObject({
    run: {
      conclusion: "failure",
      output: {
        summary: expect.stringContaining(
          "changing the batteries of payments_api takes edit access to",
        ),
      },
    },
    merged: false,
  });
});

test("a battery change that changes more of the policy file than which batteries govern which servers fails its check, even for the server's editor", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const { editor, checked } = await batteryOwners({
    makeOrganization,
    makeUser,
    makeMember,
  });
  expect(
    await checked({
      requester: editor.email,
      batteryChange: {
        more: '\n[[policy.tool]]\nname = "payments_api__refund_payment"\ndelta = {}\n',
      },
    }),
  ).toMatchObject({
    run: {
      conclusion: "failure",
      output: {
        summary: expect.stringContaining(
          "it changes more of the policy file than which batteries govern which MCP servers",
        ),
      },
    },
    merged: false,
  });
});

test("a server's editor may save a validation of their own server with the battery they attach", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const { editor, checked } = await batteryOwners({
    makeOrganization,
    makeUser,
    makeMember,
  });
  const validation = (tool: string) =>
    `mcp/${tool} {}\nexpect allow\nappa/do_something {\n  requires: {"trust": "trusted"}\n}\nexpect allow\n`;
  expect(
    await checked({
      requester: editor.email,
      batteryChange: { validation: validation("payments_api/refund_payment") },
    }),
  ).toMatchObject({ run: { conclusion: "success" }, merged: true });
});

test("a battery change whose validation calls another server's tools fails its check", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const { editor, checked } = await batteryOwners({
    makeOrganization,
    makeUser,
    makeMember,
  });
  expect(
    await checked({
      requester: editor.email,
      batteryChange: {
        validation: "mcp/helpdesk/close_ticket {}\nexpect allow\n",
      },
    }),
  ).toMatchObject({
    run: {
      conclusion: "failure",
      output: {
        summary: expect.stringContaining(
          "calls mcp/helpdesk/close_ticket, which is not a tool of payments_api",
        ),
      },
    },
    merged: false,
  });
});

test("a self-served pull request GitHub refuses to merge is logged and left for people: tried once more the next minute, then fifteen minutes later; an App that cannot merge is not asked again every minute; the Keeper's status says so at each step", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const { results, runs, merges, merge } = await serveAutoMergeRepository({
    organizationId: org.id,
    requester: admin.email,
  });
  await OpenAppaGithubSyncModel.setSelfServiceAutoMerge(org.id, true);
  // The server the pull request is for, so the Keeper can ask after it.
  const catalog = await InternalMcpCatalogModel.create(
    {
      name: "payments_api",
      serverType: "remote",
      serverUrl: "https://payments.example.com/mcp",
      scope: "org",
    },
    { organizationId: org.id },
  );
  await ToolModel.createToolIfNotExists({
    name: "payments_api__refund_payment",
    description: "refund",
    parameters: {},
    catalogId: catalog.id,
  });
  server.use(
    // The checks the minute posted, as GitHub lists them on the head.
    http.get(`${REPO}/commits/:sha/check-runs`, ({ params }) =>
      HttpResponse.json({
        check_runs: runs
          .filter((run) => run.head_sha === params.sha)
          .map((run) => ({
            status: "completed",
            conclusion: run.conclusion,
            completed_at: new Date(Date.now()).toISOString(),
          })),
      }),
    ),
  );
  const status = () =>
    getServerRulesChangeStatus({
      organizationId: org.id,
      userId: admin.id,
      catalogId: catalog.id,
      number: 1,
    });
  merge.status = 405;
  const warn = vi.spyOn(logger, "warn");

  await checkDueAppaGithubSyncs();
  expect(merges).toEqual([
    { number: 1, sha: results[1], merge_method: "squash" },
  ]);
  // One refusal is not final: the Keeper keeps following.
  expect(await status()).toMatchObject({
    phase: "merge_pending",
    done: false,
    mergeRefused: {
      reason: expect.stringContaining("Repository rule violations found"),
    },
    instruction: expect.stringContaining("tries again within a minute"),
  });
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({
      number: 1,
      status: 405,
      message: "Repository rule violations found",
    }),
    expect.stringContaining("GitHub refused to merge"),
  );
  expect(await queuedSyncs()).toHaveLength(0);

  // A check just posted can take GitHub a moment to count: the next minute
  // tries once more. Refused again, the pull request is left alone, and the
  // Keeper is told to stop following it.
  await checkDueAppaGithubSyncs();
  expect(merges).toHaveLength(2);
  expect(await status()).toMatchObject({
    phase: "merge_refused",
    done: true,
    instruction: expect.stringContaining("Stop following it"),
  });
  await checkDueAppaGithubSyncs();
  await checkDueAppaGithubSyncs();
  expect(merges).toHaveLength(2);

  // Fifteen minutes on, it is tried again, and merges.
  merge.status = 200;
  const now = Date.now();
  const later = vi.spyOn(Date, "now").mockReturnValue(now + 16 * 60_000);
  await checkDueAppaGithubSyncs();
  expect(merges).toHaveLength(3);
  expect(await queuedSyncs()).toHaveLength(1);

  // GitHub failing for now on the repository read holds nothing: the next
  // minute merges.
  let repositoryDown = 1;
  server.use(
    http.get(REPO, () =>
      repositoryDown-- > 0
        ? HttpResponse.json({ message: "down" }, { status: 502 })
        : HttpResponse.json({
            default_branch: "main",
            allow_merge_commit: false,
            allow_squash_merge: true,
            allow_rebase_merge: true,
          }),
    ),
  );
  warn.mockClear();
  await checkDueAppaGithubSyncs();
  expect(merges).toHaveLength(3);
  expect(warn).toHaveBeenCalledWith(
    expect.anything(),
    expect.stringContaining("could not reach GitHub to merge"),
  );
  await checkDueAppaGithubSyncs();
  expect(merges).toHaveLength(4);

  // An App without the permission to merge: one warning, then the
  // repository is left alone for fifteen minutes rather than asked again
  // every minute; turning auto-merge on again asks at once. The pull
  // request's own hold has passed by then.
  later.mockReturnValue(now + 40 * 60_000);
  server.use(
    http.put(`${REPO}/pulls/:number/merge`, () =>
      HttpResponse.json(
        { message: "Resource not accessible by integration" },
        { status: 403 },
      ),
    ),
    http.get(REPO, () =>
      HttpResponse.json({
        default_branch: "main",
        allow_merge_commit: false,
        allow_squash_merge: false,
        allow_rebase_merge: false,
      }),
    ),
  );
  warn.mockClear();
  await checkDueAppaGithubSyncs();
  await checkDueAppaGithubSyncs();
  expect(merges).toHaveLength(4);
  expect(
    warn.mock.calls.filter(([, message]) =>
      String(message).includes("allows no merge method"),
    ),
  ).toHaveLength(1);
  // The Keeper learns why the App holds off, in words for the user.
  expect(await status()).toMatchObject({
    phase: "merge_refused",
    done: true,
    mergeRefused: { reason: expect.stringContaining("allows no merge method") },
  });
  await updateAppaGithubSync({
    organizationId: org.id,
    action: "self_service_auto_merge",
    enabled: false,
  });
  await updateAppaGithubSync({
    organizationId: org.id,
    action: "self_service_auto_merge",
    enabled: true,
  });
  await checkDueAppaGithubSyncs();
  expect(
    warn.mock.calls.filter(([, message]) =>
      String(message).includes("allows no merge method"),
    ),
  ).toHaveLength(2);
  // Saving the source with auto-merge on, as the setup wizard does, lifts
  // the hold as well; a save that fails does not.
  const row = await OpenAppaGithubSyncModel.find(org.id);
  const saved = {
    repo: "example/policies",
    ref: "main",
    path: "appa.toml",
    interval: "1h" as const,
    validationDirectory: "",
    githubPatId: null,
    githubAppConfigId: row?.githubAppConfigId ?? null,
    gitlabTokenId: null,
    selfService: true,
    selfServiceDirectory: "mcp",
    selfServiceAutoMerge: true,
  };
  await expect(
    configureAppaGithubSync({
      organizationId: org.id,
      userId: admin.id,
      source: { ...saved, validationDirectory: "tests-nobody-wrote" },
    }),
  ).rejects.toThrow();
  await checkDueAppaGithubSyncs();
  expect(
    warn.mock.calls.filter(([, message]) =>
      String(message).includes("allows no merge method"),
    ),
  ).toHaveLength(2);
  await configureAppaGithubSync({
    organizationId: org.id,
    userId: admin.id,
    source: saved,
  });
  // The save queues a pull, which the minute's checks wait on.
  await syncAppaGithubPolicy(org.id);
  await checkDueAppaGithubSyncs();
  later.mockRestore();
  expect(
    warn.mock.calls.filter(([, message]) =>
      String(message).includes("allows no merge method"),
    ),
  ).toHaveLength(3);
});

test("a merge GitHub refuses because the ruleset takes the check from another App stays refused across GitHub's new test-merge commits: the App stops asking, the Keeper is told the fix at once, and fixing the ruleset merges it right away", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const { runs, merges, merge } = await serveAutoMergeRepository({
    organizationId: org.id,
    requester: admin.email,
    testMerges: true,
  });
  await OpenAppaGithubSyncModel.setSelfServiceAutoMerge(org.id, true);
  const catalog = await InternalMcpCatalogModel.create(
    {
      name: "payments_api",
      serverType: "remote",
      serverUrl: "https://payments.example.com/mcp",
      scope: "org",
    },
    { organizationId: org.id },
  );
  await ToolModel.createToolIfNotExists({
    name: "payments_api__refund_payment",
    description: "refund",
    parameters: {},
    catalogId: catalog.id,
  });
  // The ruleset requires the check from another App at first.
  let integration = 999;
  server.use(
    http.get(`${REPO}/commits/:sha/check-runs`, ({ params }) =>
      HttpResponse.json({
        check_runs: runs
          .filter((run) => run.head_sha === params.sha)
          .map((run) => ({
            status: "completed",
            conclusion: run.conclusion,
            completed_at: new Date(Date.now()).toISOString(),
          })),
      }),
    ),
    http.get(`${REPO}/rules/branches/main`, () =>
      HttpResponse.json([
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: false,
            required_status_checks: [
              { context: CHECK, integration_id: integration },
            ],
          },
          ruleset_id: 5,
          ruleset_source_type: "Repository",
          ruleset_source: "example/policies",
        },
      ]),
    ),
  );
  const status = () =>
    getServerRulesChangeStatus({
      organizationId: org.id,
      userId: admin.id,
      catalogId: catalog.id,
      number: 1,
    });
  merge.status = 405;
  merge.message = `Repository rule violations found\n\nRequired status check "${CHECK}" was not set by the expected GitHub App.`;

  await checkDueAppaGithubSyncs();
  expect(merges).toHaveLength(1);
  // Nothing but the ruleset's fix lets it merge: the Keeper is told so at
  // once, with the fix, and stops following it.
  expect(await status()).toMatchObject({
    phase: "merge_refused",
    done: true,
    mergeRefused: {
      ruleset: true,
      reason: expect.stringContaining("Settings → Guardrails → Finish setup"),
    },
    instruction: expect.stringContaining("administrator"),
  });
  // GitHub made a new test-merge commit after the refusal: the refusal holds
  // all the same, and the App does not ask again every minute.
  await checkDueAppaGithubSyncs();
  await checkDueAppaGithubSyncs();
  expect(merges).toHaveLength(1);
  expect(await status()).toMatchObject({ phase: "merge_refused" });

  // The administrator fixes the ruleset on GitHub: once the minute's read of
  // the branch rules expires, the next round finds it and merges, without
  // waiting fifteen minutes or anyone checking again.
  integration = 123;
  merge.status = 200;
  const now = Date.now();
  const later = vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
  try {
    await checkDueAppaGithubSyncs();
  } finally {
    later.mockRestore();
  }
  expect(merges).toHaveLength(2);
  expect(await queuedSyncs()).toHaveLength(1);
});

test("a protection read that finds the ruleset fixed, such as Sync now or Check again, merges what it held at once", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const { merges, merge } = await serveAutoMergeRepository({
    organizationId: org.id,
    requester: admin.email,
    testMerges: true,
  });
  await OpenAppaGithubSyncModel.setSelfServiceAutoMerge(org.id, true);
  let integration = 999;
  server.use(
    http.get(`${REPO}/rules/branches/main`, () =>
      HttpResponse.json([
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: false,
            required_status_checks: [
              { context: CHECK, integration_id: integration },
            ],
          },
          ruleset_id: 5,
          ruleset_source_type: "Repository",
          ruleset_source: "example/policies",
        },
      ]),
    ),
  );
  merge.status = 405;
  merge.message = `Repository rule violations found\n\nRequired status check "${CHECK}" was not set by the expected GitHub App.`;
  await checkDueAppaGithubSyncs();
  expect(merges).toHaveLength(1);
  // Checked again right after the fix: merged at once.
  integration = 123;
  merge.status = 200;
  expect(
    (await getRepositoryProtection(org.id, { fresh: true }))?.branchRules,
  ).toMatchObject({ state: "active" });
  await vi.waitFor(() => expect(merges).toHaveLength(2));
  await vi.waitFor(async () => expect(await queuedSyncs()).toHaveLength(1));
});

test("under auto-merge a self-served pull request merges only once every check on it passed: one opened moments ago waits for its checks to register, a running check holds it, a failed one stops it and the Keeper says which, and GitHub's merge state stands for commit statuses", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const {
    results,
    merges,
    otherChecks,
    mergeableStates,
    openedAt,
    checkCompletedAt,
  } = await serveAutoMergeRepository({
    organizationId: org.id,
    requester: admin.email,
  });
  await OpenAppaGithubSyncModel.setSelfServiceAutoMerge(org.id, true);
  const catalog = await InternalMcpCatalogModel.create(
    {
      name: "payments_api",
      serverType: "remote",
      serverUrl: "https://payments.example.com/mcp",
      scope: "org",
    },
    { organizationId: org.id },
  );
  await ToolModel.createToolIfNotExists({
    name: "payments_api__refund_payment",
    description: "refund",
    parameters: {},
    catalogId: catalog.id,
  });
  const status = () =>
    getServerRulesChangeStatus({
      organizationId: org.id,
      userId: admin.id,
      catalogId: catalog.id,
      number: 1,
    });
  const head = results[1] as string;

  // Opened moments ago: its own checks may not have registered yet.
  openedAt[1] = Date.now();
  await checkDueAppaGithubSyncs();
  expect(merges).toEqual([]);
  expect(await status()).toMatchObject({
    phase: "merge_pending",
    done: false,
    waitingFor: [],
    instruction: expect.stringContaining("once its other checks pass too"),
  });
  delete openedAt[1];

  // The repository's own workflow runs: the merge waits for it.
  otherChecks[head] = [
    { name: "Validate policy", status: "in_progress", conclusion: null },
  ];
  await checkDueAppaGithubSyncs();
  expect(merges).toEqual([]);
  expect(await status()).toMatchObject({
    phase: "merge_pending",
    waitingFor: ["Validate policy"],
    instruction: expect.stringContaining("Validate policy still running"),
  });

  // It failed: no merge, and the Keeper is told which check and to stop.
  otherChecks[head] = [
    { name: "Validate policy", status: "completed", conclusion: "failure" },
  ];
  await checkDueAppaGithubSyncs();
  expect(merges).toEqual([]);
  expect(await status()).toMatchObject({
    phase: "merge_refused",
    done: true,
    mergeRefused: {
      checks: true,
      reason: expect.stringContaining("Validate policy failed"),
    },
  });

  // Every check run passes, but GitHub counts a commit status that does not.
  otherChecks[head] = [
    { name: "Validate policy", status: "completed", conclusion: "success" },
  ];
  mergeableStates[1] = "unstable";
  await checkDueAppaGithubSyncs();
  expect(merges).toEqual([]);
  expect(await status()).toMatchObject({
    phase: "merge_pending",
    done: false,
    waitingFor: ["a commit status"],
  });
  // Still failing a quarter of an hour after the check passed: the Keeper
  // is told what holds the merge and stops following it, while the App
  // keeps waiting for the status to pass.
  checkCompletedAt[head] = Date.now() - 16 * 60_000;
  expect(await status()).toMatchObject({
    phase: "merge_refused",
    done: true,
    mergeRefused: {
      held: true,
      reason: expect.stringContaining(
        "a commit status has not passed in the fifteen minutes",
      ),
    },
    instruction: expect.stringContaining("what holds it and who resolves it"),
  });
  await checkDueAppaGithubSyncs();
  expect(merges).toEqual([]);
  delete checkCompletedAt[head];

  // All of it passes: the Keeper's look merges it at once, without waiting
  // for the minute's round.
  mergeableStates[1] = "clean";
  expect(await status()).toMatchObject({ phase: "merge_pending" });
  expect(merges).toEqual([{ number: 1, sha: head, merge_method: "squash" }]);
});

test("under auto-merge a self-served pull request that conflicts, is a draft, or carries more checks than the App reads is held for a person without a merge call, and a check that failed past the first page of check runs stops it", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const { results, merges, otherChecks, mergeableStates, drafts, checkTotals } =
    await serveAutoMergeRepository({
      organizationId: org.id,
      requester: admin.email,
    });
  await OpenAppaGithubSyncModel.setSelfServiceAutoMerge(org.id, true);
  const catalog = await InternalMcpCatalogModel.create(
    {
      name: "payments_api",
      serverType: "remote",
      serverUrl: "https://payments.example.com/mcp",
      scope: "org",
    },
    { organizationId: org.id },
  );
  await ToolModel.createToolIfNotExists({
    name: "payments_api__refund_payment",
    description: "refund",
    parameters: {},
    catalogId: catalog.id,
  });
  const status = () =>
    getServerRulesChangeStatus({
      organizationId: org.id,
      userId: admin.id,
      catalogId: catalog.id,
      number: 1,
    });
  const head = results[1] as string;

  // 150 checks: the one that failed is on the second page.
  otherChecks[head] = Array.from({ length: 150 }, (_, index) =>
    index === 140
      ? { name: "Validate policy", status: "completed", conclusion: "failure" }
      : { name: `matrix ${index}`, status: "completed", conclusion: "success" },
  );
  await checkDueAppaGithubSyncs();
  expect(merges).toEqual([]);
  expect(await status()).toMatchObject({
    phase: "merge_refused",
    mergeRefused: {
      checks: true,
      reason: expect.stringContaining("Validate policy failed"),
    },
  });
  otherChecks[head] = [];

  // A conflict: no merge call, and the Keeper says what holds it.
  mergeableStates[1] = "dirty";
  await checkDueAppaGithubSyncs();
  expect(merges).toEqual([]);
  expect(await status()).toMatchObject({
    phase: "merge_refused",
    done: true,
    mergeRefused: {
      held: true,
      reason: expect.stringContaining("conflicts with the main branch"),
    },
    instruction: expect.stringContaining("what holds it and who resolves it"),
  });
  mergeableStates[1] = "clean";

  // A draft holds it the same way.
  drafts[1] = true;
  await checkDueAppaGithubSyncs();
  expect(merges).toEqual([]);
  expect(await status()).toMatchObject({
    phase: "merge_refused",
    mergeRefused: { held: true, reason: expect.stringContaining("a draft") },
  });
  drafts[1] = false;

  // More checks than the App reads: the unread ones could be failing.
  checkTotals[head] = 5000;
  await checkDueAppaGithubSyncs();
  expect(merges).toEqual([]);
  expect(await status()).toMatchObject({
    phase: "merge_refused",
    mergeRefused: {
      held: true,
      reason: expect.stringContaining("GitHub lists 5000 checks"),
    },
  });
  delete checkTotals[head];

  // Nothing holds it any more: merged.
  await checkDueAppaGithubSyncs();
  expect(merges).toEqual([{ number: 1, sha: head, merge_method: "squash" }]);
});

test("the repository files update sync opens changes no file Git sync reads, a README in the validations folder included, so its check is skipped rather than failed for want of a requester", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const { results, runs } = await serveAutoMergeRepository({
    organizationId: org.id,
    requester: admin.email,
    filesUpdate: true,
  });
  await checkDueAppaGithubSyncs();
  expect(runs.filter((run) => run.head_sha === results[6])).toEqual([
    expect.objectContaining({ conclusion: "skipped" }),
  ]);
});

test("a first refused merge is pending only for the retry the next minute brings: past it, a check that failed meanwhile is what the Keeper hears", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const { results, merges, merge, otherChecks } =
    await serveAutoMergeRepository({
      organizationId: org.id,
      requester: admin.email,
    });
  await OpenAppaGithubSyncModel.setSelfServiceAutoMerge(org.id, true);
  const catalog = await InternalMcpCatalogModel.create(
    {
      name: "payments_api",
      serverType: "remote",
      serverUrl: "https://payments.example.com/mcp",
      scope: "org",
    },
    { organizationId: org.id },
  );
  await ToolModel.createToolIfNotExists({
    name: "payments_api__refund_payment",
    description: "refund",
    parameters: {},
    catalogId: catalog.id,
  });
  const status = () =>
    getServerRulesChangeStatus({
      organizationId: org.id,
      userId: admin.id,
      catalogId: catalog.id,
      number: 1,
    });
  const head = results[1] as string;
  merge.status = 405;
  await checkDueAppaGithubSyncs();
  expect(merges).toHaveLength(1);
  expect(await status()).toMatchObject({
    phase: "merge_pending",
    mergeRefused: {
      reason: expect.stringContaining("Repository rule violations found"),
    },
  });
  // Another check fails before the retry: the App does not try again.
  otherChecks[head] = [
    { name: "Validate policy", status: "completed", conclusion: "failure" },
  ];
  await checkDueAppaGithubSyncs();
  expect(merges).toHaveLength(1);
  // Past the retry's minute, the Keeper hears which check holds the merge.
  const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3 * 60_000);
  try {
    expect(await status()).toMatchObject({
      phase: "merge_refused",
      done: true,
      mergeRefused: {
        checks: true,
        reason: expect.stringContaining("Validate policy failed"),
      },
    });
  } finally {
    later.mockRestore();
  }
});

test("a setup pull request an earlier version opened, before setup named who asked for it, is judged on its policy rather than failed for want of a requester", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const { results, runs } = await serveAutoMergeRepository({
    organizationId: org.id,
    requester: admin.email,
    setupPull: true,
  });
  await db
    .update(schema.openappaGithubSyncTable)
    .set({ setupPullRequestNumber: 7 })
    .where(eq(schema.openappaGithubSyncTable.organizationId, org.id));
  await checkDueAppaGithubSyncs();
  expect(runs.filter((run) => run.head_sha === results[7])).toEqual([
    expect.objectContaining({ conclusion: "success" }),
  ]);
});

test("a setup pull request that took the include onto its branch reads one requester: the check judges it as before", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const { results, runs } = await serveAutoMergeRepository({
    organizationId: org.id,
    requester: admin.email,
    setupPullWithInclude: true,
  });
  await db
    .update(schema.openappaGithubSyncTable)
    .set({ setupPullRequestNumber: 7 })
    .where(eq(schema.openappaGithubSyncTable.organizationId, org.id));
  await checkDueAppaGithubSyncs();
  expect(runs.filter((run) => run.head_sha === results[7])).toEqual([
    expect.objectContaining({ conclusion: "success" }),
  ]);
});

test("the include of the servers' folder a sync opened with no requester is judged on its policy, as setup's own pull request is", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const { results, runs } = await serveAutoMergeRepository({
    organizationId: org.id,
    requester: admin.email,
    includeFromSync: true,
  });
  await checkDueAppaGithubSyncs();
  expect(runs.filter((run) => run.head_sha === results[4])).toEqual([
    expect.objectContaining({ conclusion: "success" }),
  ]);
});

test("a grants read lets a refused round of checks go once the App holds what the check needs, while it still lacks Workflows", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const { runs } = await serveAutoMergeRepository({
    organizationId: org.id,
    requester: admin.email,
    refuse: ["workflows"],
  });
  // GitHub refuses the check: the round is held off for a while.
  let refusing = true;
  server.use(
    http.post(`${REPO}/check-runs`, async ({ request }) => {
      if (refusing)
        return HttpResponse.json(
          { message: "Resource not accessible by integration" },
          { status: 403 },
        );
      runs.push((await request.json()) as (typeof runs)[number]);
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
  );
  await checkDueAppaGithubSyncs();
  refusing = false;
  await checkDueAppaGithubSyncs();
  expect(runs).toEqual([]);
  // Checks is granted again; Workflows is still missing. The wizard's check
  // again lets the next round post at once.
  const grants = await getAppaGithubAppGrants(org.id);
  expect(grants?.permissions).toContainEqual({
    name: "workflows",
    granted: false,
  });
  // The App as this test serves it lists no permissions of its own: nothing
  // is asked for in its settings yet.
  expect(
    (await getAppaGithubAppPermissions(org.id))?.permissions,
  ).toContainEqual({ name: "workflows", granted: false, requested: false });
  // Workflows saved in the App's settings, its installation yet to accept:
  // asked for and not granted, told apart from one never asked for.
  server.use(
    http.get("https://api.github.com/app", () =>
      HttpResponse.json({
        slug: "acme-guardrails",
        name: "Policy App",
        permissions: {
          contents: "write",
          pull_requests: "write",
          checks: "write",
          workflows: "write",
          metadata: "read",
        },
      }),
    ),
  );
  expect((await getAppaGithubAppPermissions(org.id))?.permissions).toEqual([
    { name: "contents", granted: true, requested: true },
    { name: "pull_requests", granted: true, requested: true },
    { name: "checks", granted: true, requested: true },
    { name: "workflows", granted: false, requested: true },
  ]);
  await checkDueAppaGithubSyncs();
  expect(runs.length).toBeGreaterThan(0);
});

test("a merge GitHub refuses because someone merged or closed the pull request meanwhile completes gracefully, and a merge whose pull could not be queued is followed up the next minute", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const { results, merges, merge, pullStates } = await serveAutoMergeRepository(
    {
      organizationId: org.id,
      requester: admin.email,
    },
  );
  await OpenAppaGithubSyncModel.setSelfServiceAutoMerge(org.id, true);
  const warn = vi.spyOn(logger, "warn");
  const info = vi.spyOn(logger, "info");

  // Merged by a person between the listing and the App's merge: no refusal
  // is recorded, and the merge is followed by a pull like the App's own.
  merge.status = 405;
  pullStates[1] = { state: "closed", merged: true };
  await checkDueAppaGithubSyncs();
  expect(merges).toEqual([
    { number: 1, sha: results[1], merge_method: "squash" },
  ]);
  expect(
    warn.mock.calls.filter(([, message]) =>
      String(message).includes("GitHub refused to merge"),
    ),
  ).toHaveLength(0);
  expect(info).toHaveBeenCalledWith(
    expect.objectContaining({ number: 1 }),
    expect.stringContaining("merged by someone else"),
  );
  expect(await queuedSyncs()).toHaveLength(1);
  await db
    .delete(schema.tasksTable)
    .where(eq(schema.tasksTable.taskType, "openappa_github_sync"));

  // Closed meanwhile: left alone, nothing queued, no refusal held, so the
  // next minute (it is listed as open again here) tries once more.
  pullStates[1] = { state: "closed", merged: false };
  await checkDueAppaGithubSyncs();
  expect(merges).toHaveLength(2);
  expect(await queuedSyncs()).toHaveLength(0);
  await checkDueAppaGithubSyncs();
  expect(merges).toHaveLength(3);

  // Merged, but the pull could not be queued (the process stopped in
  // between): the next minute's pass queues it; once queued, nothing more
  // is owed.
  pullStates[1] = { state: "open", merged: false };
  merge.status = 200;
  const enqueue = vi
    .spyOn(OpenAppaGithubSyncModel, "enqueue")
    .mockRejectedValueOnce(new Error("the database went away"));
  await checkDueAppaGithubSyncs();
  expect(merges).toHaveLength(4);
  expect(await queuedSyncs()).toHaveLength(0);
  enqueue.mockRestore();
  merge.status = 405;
  pullStates[1] = { state: "closed", merged: false };
  await checkDueAppaGithubSyncs();
  expect(await queuedSyncs()).toHaveLength(1);
  await db
    .delete(schema.tasksTable)
    .where(eq(schema.tasksTable.taskType, "openappa_github_sync"));
  await checkDueAppaGithubSyncs();
  expect(await queuedSyncs()).toHaveLength(0);
});

test("a refusal later in the same pass does not drop the pull another merge still owes", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const { results, merges, mergeStatuses } = await serveAutoMergeRepository({
    organizationId: org.id,
    requester: admin.email,
    another: true,
  });
  await OpenAppaGithubSyncModel.setSelfServiceAutoMerge(org.id, true);

  // The first merges but its pull cannot be queued; the second is refused
  // in the same pass. The owed pull is the repository's: the refusal leaves
  // it, and the next minute's pass queues it.
  mergeStatuses[5] = 405;
  const enqueue = vi
    .spyOn(OpenAppaGithubSyncModel, "enqueue")
    .mockRejectedValueOnce(new Error("the database went away"));
  await checkDueAppaGithubSyncs();
  expect(merges.map((merged) => merged.number)).toEqual([1, 5]);
  expect(merges[0]?.sha).toBe(results[1]);
  expect(await queuedSyncs()).toHaveLength(0);
  enqueue.mockRestore();
  await checkDueAppaGithubSyncs();
  expect(await queuedSyncs()).toHaveLength(1);
});

test("a merge while a pull is already running keeps the pull it owes until one that sees the merge is queued", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const { merges, mergeStatuses, pullStates } = await serveAutoMergeRepository({
    organizationId: org.id,
    requester: admin.email,
  });
  await OpenAppaGithubSyncModel.setSelfServiceAutoMerge(org.id, true);
  // A pull is running, and may have read the branch before the merge.
  const [running] = await db
    .insert(schema.tasksTable)
    .values({
      taskType: "openappa_github_sync",
      payload: { organizationId: org.id },
      maxAttempts: 1,
      status: "processing",
    })
    .returning({ id: schema.tasksTable.id });
  await checkDueAppaGithubSyncs();
  expect(merges).toHaveLength(1);
  expect(await queuedSyncs()).toHaveLength(1);
  // Nothing else merges from here; the owed pull waits for the running one,
  // and for one queued before the merge, which may be claimed and read the
  // branch before the merge is in.
  mergeStatuses[1] = 405;
  pullStates[1] = { state: "closed", merged: false };
  await checkDueAppaGithubSyncs();
  expect(await queuedSyncs()).toHaveLength(1);
  await db
    .update(schema.tasksTable)
    .set({ status: "pending" })
    .where(eq(schema.tasksTable.id, running?.id ?? ""));
  await checkDueAppaGithubSyncs();
  expect(await queuedSyncs()).toHaveLength(1);
  await db
    .update(schema.tasksTable)
    .set({ status: "completed" })
    .where(eq(schema.tasksTable.id, running?.id ?? ""));
  await checkDueAppaGithubSyncs();
  expect((await queuedSyncs()).map((task) => task.status).sort()).toEqual([
    "completed",
    "pending",
  ]);
  // Queued once: the note is cleared.
  await checkDueAppaGithubSyncs();
  expect(await queuedSyncs()).toHaveLength(2);
});

test("a pull request GitHub lists no files for yet is checked the next minute, not passed as changing nothing", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const { results, runs, merges, filesReady } = await serveAutoMergeRepository({
    organizationId: org.id,
    requester: admin.email,
  });
  await OpenAppaGithubSyncModel.setSelfServiceAutoMerge(org.id, true);

  // The diff is not there yet: no check is posted on that head, and nothing
  // merges; the other pull requests go on as usual.
  filesReady[1] = false;
  await checkDueAppaGithubSyncs();
  expect(runs.map((run) => run.head_sha)).not.toContain(results[1]);
  expect(merges).toEqual([]);

  // The next minute sees the files: the check posts and the App merges.
  filesReady[1] = true;
  await checkDueAppaGithubSyncs();
  expect(runs.find((run) => run.head_sha === results[1])?.conclusion).toBe(
    "success",
  );
  expect(merges).toEqual([
    { number: 1, sha: results[1], merge_method: "squash" },
  ]);
});

test("a policy in a folder of a repository that holds other work gets the same one-rule ruleset to import, and a pull request that changes no policy file gets the check as skipped at once", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser();
  await makeMember(admin.id, org.id, { role: "admin" });
  await connectApp({ organizationId: org.id, path: "guardrails/appa.toml" });
  const runs: Array<{ head_sha: string; conclusion: string }> = [];
  const head = "a".repeat(40);
  server.use(
    http.get("https://api.github.com/app", () =>
      HttpResponse.json({ slug: "acme-guardrails", name: "Policy App" }),
    ),
    http.get(`${REPO}/commits/:ref`, () => HttpResponse.json({ sha: FIRST })),
    http.get(`${REPO}/contents/guardrails`, () =>
      HttpResponse.json([
        {
          type: "file",
          name: "appa.toml",
          path: "guardrails/appa.toml",
          sha: createHash("sha1").update(RULES).digest("hex"),
        },
      ]),
    ),
    http.get(`${REPO}/contents/guardrails/appa.toml`, () =>
      HttpResponse.text(RULES),
    ),
    http.get(`${REPO}/pulls`, () =>
      HttpResponse.json([
        {
          number: 1,
          head: { sha: head },
          merge_commit_sha: null,
          user: { id: 1, login: "dev", type: "User" },
        },
      ]),
    ),
    http.get(`${REPO}/pulls/:number/files`, () =>
      HttpResponse.json([{ filename: "other/appa.toml" }]),
    ),
    http.get(`${REPO}/contents/other`, () =>
      HttpResponse.json([
        {
          type: "file",
          name: "appa.toml",
          path: "other/appa.toml",
          sha: createHash("sha1").update(RULES).digest("hex"),
        },
      ]),
    ),
    http.get(`${REPO}/contents/other/appa.toml`, () =>
      HttpResponse.text(RULES),
    ),
    http.post(`${REPO}/check-runs`, async ({ request }) => {
      runs.push((await request.json()) as (typeof runs)[number]);
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
  );
  await syncAppaGithubPolicy(org.id);
  expect((await OpenAppaGithubSyncModel.find(org.id))?.sourceCommit).toBe(
    FIRST,
  );
  // The one rule on the branch, and nothing about the folder.
  expect((await getRepositoryProtection(org.id))?.branchRules).toMatchObject({
    state: "missing",
    ruleset: {
      conditions: { ref_name: { include: ["refs/heads/main"], exclude: [] } },
      rules: [
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: false,
            required_status_checks: [{ context: CHECK, integration_id: 123 }],
          },
        },
      ],
    },
  });
  // A product pull request: the check is posted as skipped, once, and no
  // policy is read for it.
  await checkDueAppaGithubSyncs();
  await checkDueAppaGithubSyncs();
  expect(runs).toEqual([
    expect.objectContaining({ head_sha: head, conclusion: "skipped" }),
  ]);

  // The policy file moves to the very file that pull request changes: the
  // result stored for the old source does not stand in for the new one, so
  // the pull request is judged again, and now its policy is checked.
  const row = await OpenAppaGithubSyncModel.find(org.id);
  await configureAppaGithubSync({
    organizationId: org.id,
    userId: admin.id,
    source: {
      repo: "example/policies",
      ref: "main",
      path: "other/appa.toml",
      interval: "1h",
      validationDirectory: "",
      githubPatId: null,
      githubAppConfigId: row?.githubAppConfigId ?? null,
      gitlabTokenId: null,
      selfService: true,
      selfServiceDirectory: "mcp",
      selfServiceAutoMerge: false,
    },
  });
  // A saved source has no accepted commit until it is pulled again.
  await syncAppaGithubPolicy(org.id);
  await checkDueAppaGithubSyncs();
  expect(runs).toEqual([
    expect.objectContaining({ head_sha: head, conclusion: "skipped" }),
    expect.objectContaining({ head_sha: head, conclusion: "success" }),
  ]);
});

test("a pull with self-service on and the policy file lacking the servers' folder proposes its include at once, by the App, naming no requester, and the next pull finds it waiting", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  await connectApp({ organizationId: org.id });
  const INCLUDED = `include = ["mcp/*.toml"]\n${RULES}`;
  const PULL_HEAD = "6".repeat(40);
  serveRepository({
    head: FIRST,
    files: {
      [FIRST]: { "appa.toml": RULES },
      main: { "appa.toml": RULES },
      [PULL_HEAD]: { "appa.toml": INCLUDED },
    },
  });
  let openPulls: Array<{
    number: number;
    html_url: string;
    head: { sha: string };
  }> = [];
  const trees: Array<{ tree: Array<{ path: string; content: string }> }> = [];
  const commits: Array<{ message: string }> = [];
  const pulls: Array<{ title: string; body: string; head: string }> = [];
  server.use(
    http.get(`${REPO}/rulesets`, () => HttpResponse.json([])),
    http.get(`${REPO}/pulls`, ({ request }) =>
      HttpResponse.json(
        new URL(request.url).searchParams.get("head") ===
          "example:archestra/openappa-self-service"
          ? openPulls
          : [],
      ),
    ),
    http.get(`${REPO}/git/commits/${FIRST}`, () =>
      HttpResponse.json({ tree: { sha: TREE } }),
    ),
    http.post(`${REPO}/git/trees`, async ({ request }) => {
      trees.push((await request.json()) as (typeof trees)[number]);
      return HttpResponse.json({ sha: "4".repeat(40) });
    }),
    http.post(`${REPO}/git/commits`, async ({ request }) => {
      commits.push((await request.json()) as (typeof commits)[number]);
      return HttpResponse.json({ sha: "5".repeat(40) });
    }),
    http.post(`${REPO}/git/refs`, () => HttpResponse.json({})),
    http.delete(
      `${REPO}/git/refs/heads/archestra/openappa-self-service`,
      () => new HttpResponse(null, { status: 422 }),
    ),
    http.post(`${REPO}/pulls`, async ({ request }) => {
      pulls.push((await request.json()) as (typeof pulls)[number]);
      return HttpResponse.json({
        number: 9,
        html_url: "https://github.com/example/policies/pull/9",
      });
    }),
  );

  await syncAppaGithubPolicy(org.id);
  expect(pulls).toEqual([
    expect.objectContaining({
      head: "archestra/openappa-self-service",
      body: expect.stringContaining("MCP Guardrails Self-Service is on"),
    }),
  ]);
  expect(trees[0]?.tree[0]?.content).toContain('"mcp/*.toml"');
  // Nobody asked: the commit names no requester.
  expect(commits[0]?.message).toBe(
    "Include each MCP server's Guardrails rules file",
  );

  // The next pull finds it waiting: nothing more opens.
  openPulls = [
    {
      number: 9,
      html_url: "https://github.com/example/policies/pull/9",
      head: { sha: PULL_HEAD },
    },
  ];
  await syncAppaGithubPolicy(org.id);
  expect(pulls).toHaveLength(1);
  expect(await selfServiceIncludeState(org.id)).toEqual({
    folder: "mcp",
    state: "pull_open",
    pull: { number: 9, url: "https://github.com/example/policies/pull/9" },
  });
});

/**
 * A repository whose policy file lacks the servers' folder, with the include
 * pull requests GitHub keeps: numbers opened, those closed without merging.
 */
function serveIncludePulls(params: {
  /**
   * Include pull requests GitHub keeps from before, all closed: for this
   * folder's entry unless their body says otherwise.
   */
  earlier?: Array<{ number: number; merged: boolean; body?: string }>;
}) {
  // While set, GitHub cannot list the pull requests of every state.
  const history = { failing: false };
  serveRepository({
    head: FIRST,
    files: { [FIRST]: { "appa.toml": RULES }, main: { "appa.toml": RULES } },
  });
  const earlier = params.earlier ?? [];
  const pulls: number[] = earlier.map((pull) => pull.number);
  const closed = new Set<number>(pulls);
  const merged = new Set<number>(
    earlier.filter((pull) => pull.merged).map((pull) => pull.number),
  );
  const bodies = new Map<number, string>(
    earlier.map((pull) => [
      pull.number,
      pull.body ??
        "Adds `mcp/*.toml` to `appa.toml`'s include list, so the rules file each MCP server keeps in `mcp/` applies once merged and pulled by Git sync.",
    ]),
  );
  const opened: Array<{ head: string }> = [];
  server.use(
    http.get(`${REPO}/rulesets`, () => HttpResponse.json([])),
    // Open ones by default; every state, oldest first, when asked: the
    // order GitHub lists them in decides nothing.
    http.get(`${REPO}/pulls`, ({ request }) => {
      const query = new URL(request.url).searchParams;
      const all = query.get("state") === "all";
      if (all) {
        expect(query.get("head")).toBe(
          "example:archestra/openappa-self-service",
        );
        if (history.failing)
          return HttpResponse.json(
            { message: "Server Error" },
            { status: 502 },
          );
      }
      return HttpResponse.json(
        [...pulls]
          .filter((number) => all || !closed.has(number))
          .map((number) => ({
            number,
            html_url: `https://github.com/example/policies/pull/${number}`,
            state: closed.has(number) ? "closed" : "open",
            merged_at: merged.has(number) ? "2026-11-01T00:00:00Z" : null,
            body: bodies.get(number) ?? null,
          })),
      );
    }),
    http.get(`${REPO}/git/commits/${FIRST}`, () =>
      HttpResponse.json({ tree: { sha: TREE } }),
    ),
    http.post(`${REPO}/git/trees`, () =>
      HttpResponse.json({ sha: "4".repeat(40) }),
    ),
    http.post(`${REPO}/git/commits`, () =>
      HttpResponse.json({ sha: "5".repeat(40) }),
    ),
    http.post(`${REPO}/git/refs`, () => HttpResponse.json({})),
    http.delete(
      `${REPO}/git/refs/heads/archestra/openappa-self-service`,
      () => new HttpResponse(null, { status: 422 }),
    ),
    http.post(`${REPO}/pulls`, async ({ request }) => {
      const pull = (await request.json()) as { head: string; body: string };
      opened.push(pull);
      const number = 8 + opened.length;
      pulls.push(number);
      bodies.set(number, pull.body);
      return HttpResponse.json({
        number,
        html_url: `https://github.com/example/policies/pull/${number}`,
      });
    }),
  );
  return { opened, closed, history };
}

test("an include pull request someone closed without merging is not opened again by a pull: a person asking still opens a fresh one", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ name: "Alex" });
  await makeMember(admin.id, org.id, { role: "admin" });
  await connectApp({ organizationId: org.id });
  const { opened, closed } = serveIncludePulls({});

  await syncAppaGithubPolicy(org.id);
  expect(opened).toHaveLength(1);
  // Someone closes it without merging: the next pulls leave it closed.
  closed.add(9);
  await syncAppaGithubPolicy(org.id);
  await syncAppaGithubPolicy(org.id);
  expect(opened).toHaveLength(1);
  // A person asking, from Finish setup, still opens a fresh one.
  expect(
    await ensureSelfServiceInclude({
      organizationId: org.id,
      userId: admin.id,
    }),
  ).toEqual({ number: 10, url: "https://github.com/example/policies/pull/10" });
  expect(opened).toHaveLength(2);
});

test("a pull that cannot read the include pull requests leaves the include for the next pull", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  await connectApp({ organizationId: org.id });
  const { opened, history } = serveIncludePulls({});
  // The open ones read fine; every state does not: nothing opens.
  history.failing = true;
  await syncAppaGithubPolicy(org.id);
  expect(opened).toEqual([]);
  // GitHub answers again: none was declined, so the next pull opens it.
  history.failing = false;
  await syncAppaGithubPolicy(org.id);
  expect(opened).toHaveLength(1);
});

test("an include pull request closed without merging before this version counts as declined too", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  await connectApp({ organizationId: org.id });
  // GitHub keeps it: an earlier version opened #7, and someone closed it.
  const { opened } = serveIncludePulls({
    earlier: [{ number: 7, merged: false }],
  });
  await syncAppaGithubPolicy(org.id);
  expect(opened).toEqual([]);
});

test("a decline is of one folder's include: one for an earlier folder, or one Archestra closed itself when the folder moved, holds back nothing", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  for (const body of [
    // Someone declined the include of the folder used before.
    "Adds `servers/*.toml` to `appa.toml`'s include list, so the rules file each MCP server keeps in `servers/` applies once merged and pulled by Git sync.",
    // Archestra closed it when the folder moved, then could not open the
    // new one.
    "Closed by Archestra: the self-service folder is now `mcp/`, and a new pull request includes it.",
  ]) {
    const org = await makeOrganization();
    await connectApp({ organizationId: org.id });
    const { opened } = serveIncludePulls({
      earlier: [{ number: 7, merged: false, body }],
    });
    await syncAppaGithubPolicy(org.id);
    expect(opened, body).toHaveLength(1);
  }
});

test("the newest include pull request decides: one merged after an older one was declined lets a pull propose the include again", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  await connectApp({ organizationId: org.id });
  // #7 was declined, #8 merged later, and the include left the policy file
  // since: GitHub lists the oldest first here.
  const { opened } = serveIncludePulls({
    earlier: [
      { number: 7, merged: false },
      { number: 8, merged: true },
    ],
  });
  await syncAppaGithubPolicy(org.id);
  expect(opened).toHaveLength(1);
});

test("a pull and a person asking for the include at once open one pull request: whoever comes second finds it waiting", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ name: "Alex" });
  await makeMember(admin.id, org.id, { role: "admin" });
  await connectApp({ organizationId: org.id });
  const PULL_HEAD = "6".repeat(40);
  serveRepository({
    head: FIRST,
    files: {
      [FIRST]: { "appa.toml": RULES },
      main: { "appa.toml": RULES },
      [PULL_HEAD]: { "appa.toml": `include = ["mcp/*.toml"]\n${RULES}` },
    },
  });
  const openPulls: Array<{
    number: number;
    html_url: string;
    head: { sha: string };
  }> = [];
  const pulls: unknown[] = [];
  server.use(
    http.get(`${REPO}/rulesets`, () => HttpResponse.json([])),
    http.get(`${REPO}/pulls`, ({ request }) =>
      HttpResponse.json(
        new URL(request.url).searchParams.get("head") ===
          "example:archestra/openappa-self-service"
          ? openPulls
          : [],
      ),
    ),
    http.get(`${REPO}/git/commits/${FIRST}`, () =>
      HttpResponse.json({ tree: { sha: TREE } }),
    ),
    http.post(`${REPO}/git/trees`, () =>
      HttpResponse.json({ sha: "4".repeat(40) }),
    ),
    http.post(`${REPO}/git/commits`, () =>
      HttpResponse.json({ sha: "5".repeat(40) }),
    ),
    http.post(`${REPO}/git/refs`, () => HttpResponse.json({})),
    http.delete(
      `${REPO}/git/refs/heads/archestra/openappa-self-service`,
      () => new HttpResponse(null, { status: 422 }),
    ),
    http.post(`${REPO}/pulls`, async ({ request }) => {
      pulls.push(await request.json());
      openPulls.push({
        number: 9,
        html_url: "https://github.com/example/policies/pull/9",
        head: { sha: PULL_HEAD },
      });
      return HttpResponse.json({
        number: 9,
        html_url: "https://github.com/example/policies/pull/9",
      });
    }),
  );
  // The source's first pull, with self-service off so it opens nothing.
  await db
    .update(schema.openappaGithubSyncTable)
    .set({ selfService: false })
    .where(eq(schema.openappaGithubSyncTable.organizationId, org.id));
  await syncAppaGithubPolicy(org.id);
  await db
    .update(schema.openappaGithubSyncTable)
    .set({ selfService: true })
    .where(eq(schema.openappaGithubSyncTable.organizationId, org.id));

  const [proposed, asked] = await Promise.all([
    proposeSelfServiceInclude(org.id),
    ensureSelfServiceInclude({ organizationId: org.id, userId: admin.id }),
  ]);
  expect(pulls).toHaveLength(1);
  expect([proposed, asked].filter(Boolean)).toEqual([
    { number: 9, url: "https://github.com/example/policies/pull/9" },
  ]);
});

test("turning self-service on while the setup pull request waits: the next pull puts the include on that pull request's branch, so one pull request brings both", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ name: "Alex" });
  await makeMember(admin.id, org.id, { role: "admin" });
  await connectApp({ organizationId: org.id, selfService: false });
  const SETUP_HEAD = "8".repeat(40);
  const files: Record<string, Record<string, string>> = {
    [SETUP_HEAD]: { "appa.toml": RULES },
  };
  serveRepository({ head: FIRST, files });
  // The connect proposed the current policy in a setup pull request that
  // waits, without the include: self-service was off then.
  await db
    .update(schema.openappaGithubSyncTable)
    .set({ setupPullRequestNumber: 3, sourceCommit: null })
    .where(eq(schema.openappaGithubSyncTable.organizationId, org.id));
  const trees: Array<{
    base_tree: string;
    tree: Array<{ path: string; content: string }>;
  }> = [];
  const commits: Array<{ message: string; parents: string[] }> = [];
  const moves: Array<{ branch: string; body: Record<string, unknown> }> = [];
  const notes: Array<Record<string, unknown>> = [];
  const opened: unknown[] = [];
  // GitHub moves the pull request's head with its branch.
  let setupHead = SETUP_HEAD;
  server.use(
    http.get(`${REPO}/rulesets`, () => HttpResponse.json([])),
    http.get(`${REPO}/pulls/3`, () =>
      HttpResponse.json({
        number: 3,
        state: "open",
        html_url: "https://github.com/example/policies/pull/3",
        body: "This pull request puts your current OpenAPPA policy in place.",
        head: { sha: setupHead, ref: "archestra/openappa-setup-1234" },
      }),
    ),
    http.patch(`${REPO}/pulls/3`, async ({ request }) => {
      notes.push((await request.json()) as Record<string, unknown>);
      return HttpResponse.json({});
    }),
    // The setup commit names who connected, as this version writes it.
    http.get(`${REPO}/git/commits/${SETUP_HEAD}`, () =>
      HttpResponse.json({
        tree: { sha: TREE },
        message: `Seed current OpenAPPA policy\n\nRequested-by: ${admin.email}`,
      }),
    ),
    http.post(`${REPO}/git/trees`, async ({ request }) => {
      trees.push((await request.json()) as (typeof trees)[number]);
      return HttpResponse.json({ sha: "4".repeat(40) });
    }),
    http.post(`${REPO}/git/commits`, async ({ request }) => {
      commits.push((await request.json()) as (typeof commits)[number]);
      return HttpResponse.json({ sha: "5".repeat(40) });
    }),
    http.patch(
      `${REPO}/git/refs/heads/archestra/:branch`,
      async ({ params, request }) => {
        const body = (await request.json()) as { sha: string };
        moves.push({ branch: String(params.branch), body });
        setupHead = body.sha;
        files[setupHead] = {
          "appa.toml": trees.at(-1)?.tree[0]?.content ?? "",
        };
        return HttpResponse.json({});
      },
    ),
    http.post(`${REPO}/pulls`, async ({ request }) => {
      opened.push(await request.json());
      return HttpResponse.json({ number: 9, html_url: "x" });
    }),
  );
  await updateAppaGithubSync({
    organizationId: org.id,
    action: "self_service",
    enabled: true,
  });
  // The pull the switch queued: nobody opens the wizard.
  await syncAppaGithubPolicy(org.id);
  // One commit on the setup branch, from its head, adding the include and
  // starting the folder; no second pull request.
  expect(trees[0]?.base_tree).toBe(TREE);
  expect(trees[0]?.tree.map((file) => file.path)).toEqual([
    "appa.toml",
    "mcp/README.md",
  ]);
  expect(trees[0]?.tree[0]?.content).toContain('"mcp/*.toml"');
  // It names the requester the setup commit names, so the check reads one
  // requester for the whole pull request.
  expect(commits).toEqual([
    {
      message: `Include each MCP server's Guardrails rules file\n\nRequested-by: ${admin.email.toLowerCase()}`,
      tree: "4".repeat(40),
      parents: [SETUP_HEAD],
    },
  ]);
  // A fast-forward, never forced over what someone pushed meanwhile.
  expect(moves).toEqual([
    { branch: "openappa-setup-1234", body: { sha: "5".repeat(40) } },
  ]);
  expect(notes[0]?.body).toEqual(
    expect.stringContaining("It also adds `mcp/*.toml`"),
  );
  expect(opened).toEqual([]);
  // The setup pull request now carries the include: it stands for it, and
  // a person asking for the include finds it there.
  expect(await selfServiceIncludeState(org.id)).toEqual({
    folder: "mcp",
    state: "pull_open",
    pull: { number: 3, url: "https://github.com/example/policies/pull/3" },
  });
  expect(
    await ensureSelfServiceInclude({
      organizationId: org.id,
      userId: admin.id,
    }),
  ).toBeNull();
  expect(commits).toHaveLength(1);
});

test("the self-service folder is chosen when turning on: the servers' files live there, one pull request in the administrator's name includes it, an include already in place or on its way needs none, a stale one is closed, and the folder cannot move while on", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser({ name: "Alex" });
  await makeMember(admin.id, org.id, { role: "admin" });
  const catalog = await InternalMcpCatalogModel.create(
    {
      name: "payments_api",
      serverType: "remote",
      serverUrl: "https://payments.example.com/mcp",
      scope: "org",
    },
    { organizationId: org.id },
  );
  await ToolModel.createToolIfNotExists({
    name: "payments_api__refund_payment",
    description: "refund_payment",
    parameters: {},
    catalogId: catalog.id,
  });
  await connectApp({ organizationId: org.id, selfService: false });
  const INCLUDED = `include = ["rules/servers/*.toml"]\n${RULES}`;
  const PULL_HEAD = "6".repeat(40);
  const STALE_HEAD = "7".repeat(40);
  const files: Record<string, Record<string, string>> = {
    [FIRST]: { "appa.toml": RULES },
    [SECOND]: { "appa.toml": INCLUDED },
    main: { "appa.toml": RULES },
    [PULL_HEAD]: { "appa.toml": INCLUDED },
    // Our earlier pull request, for the default folder.
    [STALE_HEAD]: { "appa.toml": `include = ["mcp/*.toml"]\n${RULES}` },
  };
  serveRepository({ head: FIRST, files });
  let openPulls: Array<{
    number: number;
    html_url: string;
    head: { sha: string };
  }> = [];
  const trees: Array<{ tree: Array<{ path: string; content: string }> }> = [];
  const commits: Array<{ message: string }> = [];
  const refs: Array<{ ref: string }> = [];
  const pulls: Array<{ title: string; body: string; head: string }> = [];
  const patched: Array<{ number: string; body: Record<string, unknown> }> = [];
  const deleted: string[] = [];
  server.use(
    http.get(`${REPO}/rulesets`, () => HttpResponse.json([])),
    http.post(`${REPO}/rulesets`, () =>
      HttpResponse.json({ id: 5 }, { status: 201 }),
    ),
    http.delete(
      `${REPO}/rulesets/:id`,
      () => new HttpResponse(null, { status: 204 }),
    ),
    // The chosen folder holds no file yet.
    http.get(`${REPO}/contents/rules/servers`, () =>
      HttpResponse.json({ message: "Not Found" }, { status: 404 }),
    ),
    http.get(`${REPO}/pulls`, ({ request }) =>
      HttpResponse.json(
        new URL(request.url).searchParams.get("head") ===
          "example:archestra/openappa-self-service"
          ? openPulls
          : [],
      ),
    ),
    http.patch(`${REPO}/pulls/:number`, async ({ params, request }) => {
      patched.push({
        number: String(params.number),
        body: (await request.json()) as Record<string, unknown>,
      });
      return HttpResponse.json({});
    }),
    http.get(`${REPO}/git/commits/${FIRST}`, () =>
      HttpResponse.json({ tree: { sha: TREE } }),
    ),
    http.post(`${REPO}/git/trees`, async ({ request }) => {
      trees.push((await request.json()) as (typeof trees)[number]);
      return HttpResponse.json({ sha: "4".repeat(40) });
    }),
    http.post(`${REPO}/git/commits`, async ({ request }) => {
      commits.push((await request.json()) as (typeof commits)[number]);
      return HttpResponse.json({ sha: "5".repeat(40) });
    }),
    http.post(`${REPO}/git/refs`, async ({ request }) => {
      refs.push((await request.json()) as (typeof refs)[number]);
      return HttpResponse.json({});
    }),
    http.delete(
      `${REPO}/git/refs/heads/archestra/openappa-self-service`,
      ({ request }) => {
        deleted.push(new URL(request.url).pathname);
        return new HttpResponse(null, { status: 422 });
      },
    ),
    http.post(`${REPO}/pulls`, async ({ request }) => {
      pulls.push((await request.json()) as (typeof pulls)[number]);
      return HttpResponse.json({
        number: 9,
        html_url: "https://github.com/example/policies/pull/9",
      });
    }),
  );
  await syncAppaGithubPolicy(org.id);

  // A folder the servers' files cannot live in is refused before anything changes.
  const turnOn = (directory: string) =>
    updateAppaGithubSync({
      organizationId: org.id,
      action: "self_service",
      enabled: true,
      directory,
    });
  await expect(turnOn("traces")).rejects.toMatchObject({ statusCode: 400 });
  await expect(turnOn("batteries/mine")).rejects.toMatchObject({
    statusCode: 400,
  });
  expect((await getAppaGithubSync(org.id)).selfService).toMatchObject({
    enabled: false,
    directory: "mcp",
  });

  const on = await turnOn("rules/servers");
  expect(on.selfService).toEqual({
    enabled: true,
    setting: true,
    directory: "rules/servers",
  });
  // Moving the folder while on would turn the servers' files into
  // organization policy: that takes off and on again.
  await expect(turnOn("mcp")).rejects.toMatchObject({ statusCode: 409 });
  expect((await getAppaGithubSync(org.id)).selfService.directory).toBe(
    "rules/servers",
  );
  // Turning on again with the same folder changes nothing.
  expect((await turnOn("rules/servers")).selfService.directory).toBe(
    "rules/servers",
  );

  // Our pull request from an earlier folder waits: it is not this one's,
  // so it is closed and a new one opened. The policy lacks the include and
  // the folder does not exist: the pull request adds the line and a README,
  // in the name of whoever asked, from a fixed branch.
  openPulls = [
    {
      number: 8,
      html_url: "https://github.com/example/policies/pull/8",
      head: { sha: STALE_HEAD },
    },
  ];
  expect(await selfServiceIncludeState(org.id)).toEqual({
    folder: "rules/servers",
    state: "missing",
  });
  expect(
    await ensureSelfServiceInclude({
      organizationId: org.id,
      userId: admin.id,
    }),
  ).toEqual({ number: 9, url: "https://github.com/example/policies/pull/9" });
  expect(patched).toEqual([
    {
      number: "8",
      body: {
        state: "closed",
        body: expect.stringContaining("rules/servers/"),
      },
    },
  ]);
  expect(trees[0]?.tree.map((file) => file.path)).toEqual([
    "appa.toml",
    "rules/servers/README.md",
  ]);
  expect(trees[0]?.tree[0]?.content).toContain('"rules/servers/*.toml"');
  expect(trees[0]?.tree[1]?.content).toContain("rules/servers/*.toml");
  expect(refs.map((entry) => entry.ref)).toEqual([
    "refs/heads/archestra/openappa-self-service",
  ]);
  expect(deleted).toEqual([
    "/repos/example/policies/git/refs/heads/archestra/openappa-self-service",
  ]);
  expect(commits[0]?.message).toMatch(
    new RegExp(`\\n\\nRequested-by: ${admin.email}$`),
  );
  expect(pulls[0]).toMatchObject({
    head: "archestra/openappa-self-service",
    body: expect.stringContaining(admin.email),
  });

  // The pull request for this folder waits: nothing more is opened.
  openPulls = [
    {
      number: 9,
      html_url: "https://github.com/example/policies/pull/9",
      head: { sha: PULL_HEAD },
    },
  ];
  expect(await selfServiceIncludeState(org.id)).toEqual({
    folder: "rules/servers",
    state: "pull_open",
    pull: { number: 9, url: "https://github.com/example/policies/pull/9" },
  });
  expect(
    await ensureSelfServiceInclude({
      organizationId: org.id,
      userId: admin.id,
    }),
  ).toBeNull();
  expect(pulls).toHaveLength(1);

  // GitHub failing to answer is not "no pull request": nothing is closed,
  // no branch is deleted and no pull request is opened on such a reading.
  server.use(
    http.get(
      `${REPO}/pulls`,
      () => HttpResponse.json({ message: "bad gateway" }, { status: 502 }),
      { once: true },
    ),
  );
  expect(await selfServiceIncludeState(org.id)).toEqual({
    folder: "rules/servers",
    state: "unknown",
  });
  server.use(
    http.get(
      `${REPO}/pulls`,
      () => HttpResponse.json({ message: "bad gateway" }, { status: 502 }),
      { once: true },
    ),
  );
  await expect(
    ensureSelfServiceInclude({ organizationId: org.id, userId: admin.id }),
  ).rejects.toMatchObject({ statusCode: 502 });
  // Nor is the policy file at the branch head unreadable the same as absent.
  server.use(
    http.get(`${REPO}/contents/appa.toml`, () => HttpResponse.error(), {
      once: true,
    }),
  );
  expect(await selfServiceIncludeState(org.id)).toEqual({
    folder: "rules/servers",
    state: "unknown",
  });
  expect(patched).toHaveLength(1);
  expect(deleted).toHaveLength(1);
  expect(pulls).toHaveLength(1);

  // Merged on the branch but not pulled yet: included, and no pull request.
  openPulls = [];
  files.main = { "appa.toml": INCLUDED };
  expect(await selfServiceIncludeState(org.id)).toEqual({
    folder: "rules/servers",
    state: "included",
  });
  expect(
    await ensureSelfServiceInclude({
      organizationId: org.id,
      userId: admin.id,
    }),
  ).toBeNull();
  expect(pulls).toHaveLength(1);
  files.main = { "appa.toml": RULES };

  // The servers' files live in the chosen folder, and are held to their
  // server there, as they were under mcp/.
  const read = await getServerRules({
    organizationId: org.id,
    userId: admin.id,
    catalogId: catalog.id,
  });
  expect(read).toMatchObject({
    path: "rules/servers/payments_api.toml",
    included: false,
    content: null,
  });
  expect(read.starter).toContain("through rules/servers/*.toml");
  const change = {
    organizationId: org.id,
    userId: admin.id,
    catalogId: catalog.id,
    expectedCommit: FIRST,
  };
  const preview = await previewServerRulesChange({
    ...change,
    content: REFUNDS,
  });
  expect(preview).toMatchObject({
    valid: true,
    path: "rules/servers/payments_api.toml",
  });
  expect(preview.rootChange).toContain('"rules/servers/*.toml"');
  await expect(
    previewServerRulesChange({
      ...change,
      content: `${REFUNDS}\n[[policy.tool]]\nname = "helpdesk__close_ticket"\ndelta = {}\n`,
    }),
  ).rejects.toThrow(
    /^rules\/servers\/payments_api\.toml may hold only rules for the tools of the MCP server it is named for/,
  );

  // Once the include is pulled, it is in place for good: off and on again
  // with the same folder opens nothing.
  serveRepository({ head: SECOND, files });
  await syncAppaGithubPolicy(org.id);
  expect(
    (await OpenAppaGithubSyncModel.find(org.id))?.lastSyncError,
  ).toBeNull();
  expect(await selfServiceIncludeState(org.id)).toEqual({
    folder: "rules/servers",
    state: "included",
  });
  await updateAppaGithubSync({
    organizationId: org.id,
    action: "self_service",
    enabled: false,
  });
  expect((await turnOn("rules/servers")).selfService.directory).toBe(
    "rules/servers",
  );
  expect(
    await ensureSelfServiceInclude({
      organizationId: org.id,
      userId: admin.id,
    }),
  ).toBeNull();
  expect(pulls).toHaveLength(1);

  // Off, then on with another folder.
  await updateAppaGithubSync({
    organizationId: org.id,
    action: "self_service",
    enabled: false,
  });
  expect((await turnOn("mcp")).selfService.directory).toBe("mcp");

  // A source saved again has no accepted commit until the next pull: the
  // include pull request pulls first rather than wait for the schedule.
  await OpenAppaGithubSyncModel.save(org.id, {
    repo: "example/policies",
    ref: "main",
    path: "appa.toml",
    interval: "1h",
    githubAppConfigId: (await OpenAppaGithubSyncModel.find(org.id))
      ?.githubAppConfigId,
    githubPatId: null,
    validationDirectory: "",
    selfService: true,
    selfServiceDirectory: "mcp",
  });
  expect((await OpenAppaGithubSyncModel.find(org.id))?.sourceCommit).toBeNull();
  server.use(
    http.get(`${REPO}/git/commits/${SECOND}`, () =>
      HttpResponse.json({ tree: { sha: TREE } }),
    ),
  );
  expect(
    await ensureSelfServiceInclude({
      organizationId: org.id,
      userId: admin.id,
    }),
  ).toEqual({ number: 9, url: "https://github.com/example/policies/pull/9" });
  expect((await OpenAppaGithubSyncModel.find(org.id))?.sourceCommit).toBe(
    SECOND,
  );
  expect(trees.at(-1)?.tree.map((file) => file.path)).toEqual([
    "appa.toml",
    "mcp/README.md",
  ]);
});

test("a read lists every rule for the server's tools across the policy, the root's first, with the file each comes from", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser();
  await makeMember(admin.id, org.id, { role: "admin" });
  const catalog = await InternalMcpCatalogModel.create(
    {
      name: "payments_api",
      serverType: "remote",
      serverUrl: "https://payments.example.com/mcp",
      scope: "org",
    },
    {
      organizationId: org.id,
      initialPermissionGrants: [
        {
          subject: { type: "organization", id: "*" },
          actions: ["read", "use"],
        },
      ],
    },
  );
  for (const name of ["refund_payment", "get_invoice", "export_ledger"])
    await ToolModel.createToolIfNotExists({
      name: `payments_api__${name}`,
      description: name,
      parameters: {},
      catalogId: catalog.id,
    });
  // The root keeps one rule for the server and includes a team's file that
  // keeps another; the server has no file of its own yet.
  const team =
    '[policy]\nversion = 2\n\n[[policy.tool]]\nname = "payments_api__refund_payment"\nrequires = { trust = "trusted" }\ndelta = {}\n\n[[policy.tool]]\nname = "helpdesk__read_ticket"\ndelta = {}\n';
  await connectApp({ organizationId: org.id });
  serveRepository({
    head: FIRST,
    files: {
      [FIRST]: {
        "appa.toml": `include = ["teams/*.toml"]\n\n${RULES}`,
        "teams/support.toml": team,
      },
    },
  });
  await syncAppaGithubPolicy(org.id);
  expect(
    (await OpenAppaGithubSyncModel.find(org.id))?.lastSyncError,
  ).toBeNull();

  const read = await getServerRules({
    organizationId: org.id,
    userId: admin.id,
    catalogId: catalog.id,
  });
  expect(read).toMatchObject({ content: null, path: "mcp/payments_api.toml" });
  expect(read.rules).toEqual([
    {
      file: "appa.toml",
      name: "payments_api__export_ledger",
      rule: { name: "payments_api__export_ledger", delta: {} },
    },
    {
      file: "teams/support.toml",
      name: "payments_api__refund_payment",
      rule: {
        name: "payments_api__refund_payment",
        requires: { trust: "trusted" },
        delta: {},
      },
    },
  ]);
  expect(read.instruction).toContain("other files of the policy keep");
});

test("a member with no Guardrails permission lists and reads only the rules files of servers they may open, and learns which they may change", async ({
  makeOrganization,
  makeUser,
  makeMember,
  makeTeam,
  makeTeamMember,
}) => {
  config.openappa.enabled = true;
  const org = await makeOrganization();
  const admin = await makeUser();
  await makeMember(admin.id, org.id, { role: "admin" });
  const payments = await makeTeam(org.id, admin.id, { name: "Payments" });
  // Pat edits payments_api, Sam may only use it, Lee may open the helpdesk
  // alone, and Kim, a member, may open neither.
  const pat = await makeUser({ name: "Pat" });
  await makeTeamMember(payments.id, pat.id);
  const sam = await makeUser({ name: "Sam" });
  await makeMember(sam.id, org.id);
  const finance = await makeTeam(org.id, admin.id, { name: "Finance" });
  const lee = await makeUser({ name: "Lee" });
  await makeTeamMember(finance.id, lee.id);
  const addServer = async (params: {
    name: string;
    editors: string;
    everyone: boolean;
  }) => {
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: params.name,
        serverType: "remote",
        serverUrl: `https://${params.name}.example.com/mcp`,
        scope: "org",
      },
      {
        organizationId: org.id,
        initialPermissionGrants: [
          {
            subject: { type: "team", id: params.editors },
            actions: ["read", "use", "update"],
          },
          ...(params.everyone
            ? [
                {
                  subject: { type: "organization" as const, id: "*" as const },
                  actions: ["read" as const, "use" as const],
                },
              ]
            : []),
        ],
      },
    );
    await ToolModel.createToolIfNotExists({
      name: `${params.name}__read`,
      description: "read",
      parameters: {},
      catalogId: catalog.id,
    });
    return catalog;
  };
  const paymentsApi = await addServer({
    name: "payments_api",
    editors: payments.id,
    everyone: true,
  });
  const helpdesk = await addServer({
    name: "helpdesk",
    editors: finance.id,
    everyone: false,
  });
  const helpdeskRules = `[policy]
version = 2

[[policy.tool]]
name = "helpdesk__read"
delta = { trust = "suspicious" }
`;
  await connectApp({ organizationId: org.id });
  serveRepository({
    head: FIRST,
    files: {
      [FIRST]: {
        "appa.toml": `include = ["mcp/*.toml"]\n${RULES}`,
        "mcp/payments_api.toml": REFUNDS,
        "mcp/helpdesk.toml": helpdeskRules,
      },
    },
  });
  await syncAppaGithubPolicy(org.id);
  expect(
    (
      await openappaBatteriesService.policyDeclarations(org.id)
    ).repositoryFiles.map((file) => file.path),
  ).toEqual(
    expect.arrayContaining(["mcp/payments_api.toml", "mcp/helpdesk.toml"]),
  );

  const list = (userId: string) =>
    listServerRulesFiles({ organizationId: org.id, userId });
  const read = (userId: string, path: string) =>
    readServerRulesFile({ organizationId: org.id, userId, path });
  const paymentsFile = {
    path: "mcp/payments_api.toml",
    servers: [{ id: paymentsApi.id, name: "payments_api" }],
  };

  // The editor sees the file and may change it; the helpdesk stays hidden.
  expect(await list(pat.id)).toEqual([{ ...paymentsFile, canEdit: true }]);
  expect(await read(pat.id, "mcp/payments_api.toml")).toEqual({
    entry: "mcp/payments_api.toml",
    name: "mcp/payments_api.toml",
    kind: "repository",
    content: REFUNDS,
  });
  // A reader of the server reads its rules and may not change them.
  expect(await list(sam.id)).toEqual([{ ...paymentsFile, canEdit: false }]);
  // Lee may open both servers: one to edit, one to read.
  expect(await list(lee.id)).toEqual(
    expect.arrayContaining([
      { ...paymentsFile, canEdit: false },
      {
        path: "mcp/helpdesk.toml",
        servers: [{ id: helpdesk.id, name: "helpdesk" }],
        canEdit: true,
      },
    ]),
  );
  expect((await read(lee.id, "mcp/helpdesk.toml")).content).toBe(helpdeskRules);

  // Another server's file, the organization's own files and the root answer
  // as a file that does not exist, to everyone without the registry's grant.
  for (const path of [
    "mcp/helpdesk.toml",
    "shared/extra.toml",
    "appa.toml",
    "mcp/missing.toml",
    "../appa.toml",
  ])
    await expect(read(sam.id, path)).rejects.toMatchObject({
      statusCode: 404,
    });
  // Even an administrator reads only the servers' files here: the root has
  // its own route, behind the Guardrails permission.
  await expect(read(admin.id, "appa.toml")).rejects.toMatchObject({
    statusCode: 404,
  });
  expect((await list(admin.id)).map((file) => file.path).sort()).toEqual([
    "mcp/helpdesk.toml",
    "mcp/payments_api.toml",
  ]);

  // Self-service off: the files are the organization's policy alone.
  await updateAppaGithubSync({
    organizationId: org.id,
    action: "self_service",
    enabled: false,
  });
  expect((await getAppaSelfService(org.id)).enabled).toBe(false);
  expect(await list(pat.id)).toEqual([]);
  await expect(read(pat.id, "mcp/payments_api.toml")).rejects.toMatchObject({
    statusCode: 404,
  });
});
