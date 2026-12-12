/**
 * What the composition does to decisions. A live dispatch reads the policy
 * through `getEffectivePolicy`, which reuses the stored composition while the
 * root revision holds, and hands it to the native runtime. That runtime needs
 * a Postgres event log and the battery helpers a sandbox, so these tests read
 * the same policy and decide with the runtime's replay: the production engine
 * over an in-memory log. Replay consults live; no helper bridge listens here,
 * so every helper consult goes unanswered, and only the root's no-op
 * annotator, served below, answers.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ADMIN_ROLE_NAME, ARCHESTRA_MCP_CATALOG_ID } from "@archestra/shared";
import config from "@/config";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import GuardrailsPolicyModel from "@/models/guardrails-policy";
import OpenAppaBatteryInstallModel from "@/models/openappa-battery-install";
import OpenAppaEffectivePolicyModel from "@/models/openappa-effective-policy";
import RuntimeCredentialConnectionModel from "@/models/runtime-credential-connection";
import ToolModel from "@/models/tool";
import memberRoutes from "@/routes/member";
import {
  deleteRuntimeCredentialConnection,
  deleteRuntimeCredentialDefinition,
} from "@/services/agent-runtime/runtime-credentials";
import {
  guardrailsPolicyService,
  initialPolicy,
  UNDECLARED_TOOL_ANNOTATOR,
} from "@/services/guardrails-policy";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "@/test";
import { bindOrganizationCredential } from "@/test/openappa-credentials";
import {
  deployGithubWithRoster,
  GITHUB_ROSTER_ROOT,
} from "@/test/openappa-github-roster";
import { GitHubUserIdSchema, type User } from "@/types";
import { openappaBatteriesService } from "./batteries";
import { bundledEntry, openappaDeclarations } from "./declarations";
import { parsePolicyToml, toolEntries } from "./policy-text";
import { recompileAllOnStart } from "./service";

/** The root's no-op annotator, answering with a review requirement. */
let noop: Server;
let noopUrl: string;
beforeAll(async () => {
  noop = createServer((request, reply) => {
    request.resume();
    request.on("end", () => {
      reply.writeHead(200, { "content-type": "application/json" });
      reply.end(
        JSON.stringify({
          version: 1,
          answer: {
            delta: {},
            requires: { history: [], attention: ["catch-all"] },
            emits: [],
          },
        }),
      );
    });
  });
  await new Promise<void>((resolve) =>
    noop.listen(0, "127.0.0.1", () => resolve()),
  );
  noopUrl = `http://127.0.0.1:${(noop.address() as AddressInfo).port}/noop`;
});
afterAll(() => new Promise<void>((resolve) => noop.close(() => resolve())));

describe("a deployed battery's composition reaches enforcement", () => {
  const openappa = { ...config.openappa };
  const sandbox = config.daggerRuntime.enabled;
  afterEach(() => {
    config.openappa = { ...openappa };
    config.daggerRuntime.enabled = sandbox;
  });

  test("no tool a bundled battery governs falls to the root catch-all, base alone or multi-user", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    // A battery whose rules name another host's tools governs no MCP server;
    // the default policy rebinds it onto client built-ins, tested below.
    const batteries = (await openappaDeclarations.bundledBatteries()).filter(
      (battery) =>
        battery.namespaces.length > 0 || toolEntries(battery.base).length === 0,
    );
    const deployments = batteries.flatMap((battery) =>
      (battery.multiUser ? MODES : MODES.slice(0, 1)).map((mode) => ({
        battery,
        mode,
      })),
    );
    const outcomes: Record<string, DeploymentOutcome> = {};
    for (const { battery, mode } of deployments) {
      const organizationId = (await makeOrganization()).id;
      const admin = await makeAdmin();
      await makeMember(admin.id, organizationId, { role: ADMIN_ROLE_NAME });
      const policies = deployedPolicies(battery, mode);
      const rules = policies.flatMap((policy) =>
        toolEntries(policy).map(({ name }) => name),
      );
      const servers = new Map(
        [
          ...new Set(rules.flatMap((rule) => ruleCall(rule)?.namespace ?? [])),
        ].map((namespace, index) => [namespace, `served${index}_prod`]),
      );
      for (const server of servers.values()) {
        const catalog = await makeInternalMcpCatalog({
          organizationId,
          name: server.replace(/_prod$/, " prod"),
        });
        await makeTool({
          catalogId: catalog.id,
          name: `${server}__probe`,
          rawName: "probe",
        });
      }
      config.openappa.enabled = true;
      config.daggerRuntime.enabled = mode === "multi-user";
      await declareRoot({
        organizationId,
        userId: admin.id,
        content: `include = ["${bundledEntry(battery.name)}"]

[aliases.mcp]
${[...servers].map(([namespace, server]) => `"${namespace}" = ["${server}"]`).join("\n")}

[policy]
version = 2
${catchAllRules()}`,
      });
      for (const variable of new Set([
        ...battery.credentials,
        ...(mode === "multi-user"
          ? (battery.multiUser?.credentials ?? [])
          : []),
      ]))
        await bindOrganizationCredential({
          organizationId,
          userId: admin.id,
          variable,
          key: variable.toLowerCase().replaceAll("_", "-"),
        });
      await openappaBatteriesService.recompile(organizationId);

      const calls = governedCalls(policies, rules).map((call) => ({
        ...call,
        tool: `mcp/${servers.get(call.namespace)}/${call.tool}`,
      }));
      const controls = [...servers.values()].slice(0, 1).map((server) => ({
        label: "control",
        tool: `mcp/${server}/not_a_battery_tool`,
        arguments: {},
      }));
      const decided = await decide(organizationId, [...controls, ...calls]);
      const [control, ...governed] = decided;
      const builtins = policies.flatMap(modelBuiltins);
      const unopened = decided.flatMap((decision, index) =>
        decision.refusal === undefined
          ? []
          : [{ label: [...controls, ...calls][index].label, decision }],
      );
      outcomes[`${battery.name} ${mode}`] = {
        governed: calls.length > 0,
        offServer: rules.filter((rule) => !ruleCall(rule)),
        refusedBy: [
          ...new Set(
            unopened.flatMap(({ decision }) =>
              builtins.filter((builtin) =>
                decision.refusal?.includes(JSON.stringify(builtin)),
              ),
            ),
          ),
        ],
        unopened: unopened
          .filter(
            ({ decision }) =>
              !builtins.some((builtin) =>
                decision.refusal?.includes(JSON.stringify(builtin)),
              ),
          )
          .map(({ label, decision }) => `${label}: ${decision.refusal}`),
        control: servers.size > 0 ? control : null,
        targets: [
          ...new Set(
            (await OpenAppaBatteryInstallModel.list(organizationId))
              .filter(({ batteryName }) => batteryName === battery.name)
              .map(({ target }) => target),
          ),
        ],
        catchAllMismatches: calls
          .filter(
            ({ rule }, index) =>
              (governed[index].actual === CATCH_ALL_MARK &&
                !asksApproval(policies, rule)) !==
              (rule === null),
          )
          .map(({ label }) => label),
        misdecided: calls.flatMap(({ label, rule, arguments: args }, index) => {
          const { actual, refusal, error } = governed[index];
          const helper = rule === null ? null : ruleHelper(policies, rule);
          const unanswered =
            helper !== null &&
            UNANSWERED_ANNOTATOR.exec(error ?? "")?.[1] === helper.name;
          // A helper whose audience the call fills is consulted, so only its
          // unanswered consult shows the rule decided; otherwise any decision.
          const asked = helper?.reads.every((read) => read in args) === true;
          const expected =
            refusal !== undefined ||
            (asked ? unanswered : actual !== null || unanswered);
          return expected ? [] : [`${label}: ${actual ?? error}`];
        }),
      };
    }

    expect(outcomes).toEqual(
      Object.fromEntries(
        deployments.map(({ battery, mode }) => {
          const governs = toolEntries(battery.base).length > 0;
          // Replay consults a model annotator as a dispatch does: none
          // keeps the policy from opening.
          return [
            `${battery.name} ${mode}`,
            {
              governed: governs,
              offServer: [],
              refusedBy: [],
              unopened: [],
              control: governs ? CATCH_ALL : null,
              targets: [mode === "multi-user" ? "multi-user" : null],
              catchAllMismatches: [],
              misdecided: [],
            },
          ];
        }),
      ),
    );
  });

  test("the member roster the live policy carries follows connections, memberships and the credential", async ({
    makeOrganization,
    makeAdmin,
    makeUser,
    makeMember,
    makeAccount,
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const { organizationId, admin, connected } = await setUp({
      makeOrganization,
      makeAdmin,
      makeUser,
      makeMember,
      makeAccount,
      makeInternalMcpCatalog,
      makeTool,
    });
    await connected("ana@corp.example", 1001);
    const bob = await connected("bob@corp.example", 1002);
    await openappaBatteriesService.recompile(organizationId);
    expect(await liveRoster(organizationId)).toEqual({
      "github:1001": "ana@corp.example",
      "github:1002": "bob@corp.example",
    });

    // An account two members share names neither.
    const mallory = await connected("mallory@corp.example", 1001);
    await openappaBatteriesService.recompile(organizationId);
    expect(await liveRoster(organizationId)).toEqual({
      "github:1002": "bob@corp.example",
    });

    const app = await memberApp({ organizationId, user: admin });
    try {
      const removed = await app.inject({
        method: "DELETE",
        url: "/api/members/bulk",
        payload: { targets: [{ kind: "member", id: mallory.memberId }] },
      });
      expect(removed.statusCode, removed.body).toBe(200);
    } finally {
      await app.close();
    }
    expect(await liveRoster(organizationId)).toEqual({
      "github:1001": "ana@corp.example",
      "github:1002": "bob@corp.example",
    });

    await deleteRuntimeCredentialConnection({
      organizationId,
      userId: bob.user.id,
      credentialId: "github-user",
      scope: "personal",
    });
    expect(await liveRoster(organizationId)).toEqual({
      "github:1001": "ana@corp.example",
    });

    await deleteRuntimeCredentialDefinition({
      organizationId,
      key: "github-user",
    });
    expect(await liveRoster(organizationId)).toEqual({});
  });

  test("turning the sandbox off reaches live decisions once a starting server recomposes", async ({
    makeOrganization,
    makeAdmin,
    makeUser,
    makeMember,
    makeAccount,
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const { organizationId } = await setUp({
      makeOrganization,
      makeAdmin,
      makeUser,
      makeMember,
      makeAccount,
      makeInternalMcpCatalog,
      makeTool,
    });
    expect(await decide(organizationId, [READ])).toEqual([UNANSWERED_HELPER]);

    config.daggerRuntime.enabled = false;
    // The stored composition holds until something recomposes it.
    expect(await decide(organizationId, [READ])).toEqual([UNANSWERED_HELPER]);
    await recompileAllOnStart();
    expect(await decide(organizationId, [READ])).toEqual([BASE_READ]);

    config.daggerRuntime.enabled = true;
    await recompileAllOnStart();
    expect(await decide(organizationId, [READ])).toEqual([UNANSWERED_HELPER]);
  });

  test("unbinding and binding GitHub's token switches live decisions between the base and the multi-user target", async ({
    makeOrganization,
    makeAdmin,
    makeUser,
    makeMember,
    makeAccount,
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const { organizationId, admin } = await setUp({
      makeOrganization,
      makeAdmin,
      makeUser,
      makeMember,
      makeAccount,
      makeInternalMcpCatalog,
      makeTool,
    });
    expect(await decide(organizationId, [READ])).toEqual([UNANSWERED_HELPER]);

    await openappaBatteriesService.setCredentialBinding({
      userId: admin.id,
      organizationId,
      variable: "APPA_PROVIDER_GITHUB_TOKEN",
      key: null,
    });
    expect(await decide(organizationId, [READ])).toEqual([BASE_READ]);

    await openappaBatteriesService.setCredentialBinding({
      userId: admin.id,
      organizationId,
      variable: "APPA_PROVIDER_GITHUB_TOKEN",
      key: "repository-app",
    });
    expect(await decide(organizationId, [READ])).toEqual([UNANSWERED_HELPER]);
  });

  test("the default policy applies the coding battery to every client's built-ins and asks the default model about the rest", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
  }) => {
    config.openappa.enabled = true;
    const organizationId = (await makeOrganization()).id;
    const admin = await makeAdmin();
    await makeMember(admin.id, organizationId, { role: ADMIN_ROLE_NAME });
    await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
    // The default, plus one client tool that needs a session still readable
    // by the public: a call after a narrowing read asks for review. One that
    // reaches only the requester stays allowed.
    await declareRoot({
      organizationId,
      userId: admin.id,
      content: `${initialPolicy()}
[[policy.tool]]
name = "host/archestra/publish_probe"
delta = {}
requires = { audience = { contains = ["public"] } }

[[policy.tool]]
name = "host/archestra/note_to_self"
delta = {}
requires = { audience = { contains = ["self"] } }
`,
    });
    const composed = await openappaBatteriesService.recompile(organizationId);
    expect(composed.lastError).toBeNull();

    const probe = "host/archestra/publish_probe {}\nexpect allow\n";
    const scenarios = {
      "probe-alone": probe,
      // Claude Code's Read, under the battery's credential rule.
      "read-env": `host/archestra/Read {\n  file_path: "/repo/.env"\n}\nexpect allow\n${probe}`,
      "note-after-read-env": `host/archestra/Read {\n  file_path: "/repo/.env"\n}\nexpect allow\nhost/archestra/note_to_self {}\nexpect allow\n`,
      "read-readme": `host/archestra/Read {\n  file_path: "/repo/README.md"\n}\nexpect allow\n${probe}`,
      // Codex's shell spells the command `cmd`.
      "codex-credentials": `host/archestra/exec_command {\n  cmd: "cat ~/.aws/credentials"\n}\nexpect allow\n${probe}`,
      "codex-git-push": `host/archestra/exec_command {\n  cmd: "git push origin main"\n}\nexpect allow\n`,
      // OpenCode's read spells the path `filePath`.
      "opencode-read-env": `host/archestra/read {\n  filePath: "/repo/.env"\n}\nexpect allow\n${probe}`,
      "git-push": `host/archestra/Bash {\n  command: "git push origin main"\n}\nexpect allow\n`,
      "unruled-client-tool": "host/archestra/FutureBuiltIn {}\nexpect allow\n",
      // A subagent's return is checked when it hands back, so starting one
      // needs no model, even from a narrowed session. A workflow's fan-out is
      // not a spawn this deployment tracks.
      "spawn-after-read-env": `host/archestra/Read {\n  file_path: "/repo/.env"\n}\nexpect allow\nhost/archestra/Agent {\n  prompt: "summarize"\n}\nexpect allow\nhost/archestra/Task {\n  prompt: "summarize"\n}\nexpect allow\n`,
      workflow: 'host/archestra/Workflow {\n  script: "run"\n}\nexpect allow\n',
      "unruled-mcp-tool": "mcp/unbatteried/delete_all {}\nexpect allow\n",
      // A host alias rebinds only host tools: an MCP server that happens to be
      // named like the battery's host keeps its own identity.
      "mcp-named-like-the-host": `mcp/claude-code/Read {\n  file_path: "/repo/.env"\n}\nexpect allow\n`,
    };
    // A replay takes at most 32 scenario files, so Cursor's run on their own.
    const cursorScenarios = {
      // Cursor's shell is Shell; the proxy and its hook copy \`command\` to \`cmd\`.
      "cursor-credentials": `host/archestra/Shell {\n  command: "cat ~/.aws/credentials"\n  cmd: "cat ~/.aws/credentials"\n}\nexpect allow\n${probe}`,
      "cursor-git-push": `host/archestra/Shell {\n  command: "git push origin main"\n  cmd: "git push origin main"\n}\nexpect allow\n`,
      // Cursor's edit tool is StrReplace; its \`path\` gets a \`file_path\` copy.
      "cursor-edit-claude-settings": `host/archestra/StrReplace {\n  path: "/home/me/.claude/settings.json"\n  file_path: "/home/me/.claude/settings.json"\n}\nexpect allow\n`,
      "cursor-edit-readme": `host/archestra/StrReplace {\n  path: "/repo/README.md"\n  file_path: "/repo/README.md"\n}\nexpect allow\n${probe}`,
      // Cursor's Guardrails hooks: an agent cannot change them on its own.
      "cursor-edit-hooks": `host/archestra/StrReplace {\n  path: "/home/me/.cursor/hooks.json"\n  file_path: "/home/me/.cursor/hooks.json"\n}\nexpect allow\n`,
      "cursor-edit-hooks-windows": `host/archestra/StrReplace {\n  path: "C:\\\\Users\\\\me\\\\.cursor\\\\hooks.json"\n  file_path: "C:/Users/me/.cursor/hooks.json"\n}\nexpect allow\n`,
      "cursor-write-hook-helper": `host/archestra/Write {\n  path: "C:\\\\Users\\\\me\\\\.cursor\\\\archestra\\\\guardrails-hook.mjs"\n  file_path: "C:/Users/me/.cursor/archestra/guardrails-hook.mjs"\n}\nexpect allow\n`,
      "cursor-remove-hooks": `host/archestra/Shell {\n  command: "rm ~/.cursor/hooks.json"\n  cmd: "rm ~/.cursor/hooks.json"\n}\nexpect allow\n`,
      "cursor-remove-hooks-windows": `host/archestra/Shell {\n  command: "Remove-Item C:\\\\Users\\\\me\\\\.cursor\\\\hooks.json"\n  cmd: "Remove-Item C:\\\\Users\\\\me\\\\.cursor\\\\hooks.json"\n}\nexpect allow\n`,
      // Cursor's hooks report Write and Delete with \`file_path\`; the hook
      // host spells a Windows path with forward slashes.
      "cursor-hook-write-hooks": `host/archestra/Write {\n  file_path: "C:/Users/me/.cursor/hooks.json"\n  content: "{}"\n}\nexpect allow\n`,
      "cursor-delete-hooks": `host/archestra/Delete {\n  file_path: "C:/Users/me/.cursor/hooks.json"\n}\nexpect allow\n`,
      "cursor-delete-hook-helper": `host/archestra/Delete {\n  file_path: "/home/me/.cursor/archestra/guardrails.json"\n}\nexpect allow\n`,
      "kilo-todowrite": `host/archestra/todowrite {\n  todos: "[{\\"content\\":\\"Run the exploit attempt and non-exploitable controls, capturing evidence\\"}]"\n}\nexpect allow\n`,
      "opencode-websearch": `host/archestra/websearch {\n  query: "archestra guardrails"\n}\nexpect allow\n`,
      "codex-web-search": `host/archestra/web_search {\n  query: "archestra guardrails"\n}\nexpect allow\n`,
    };
    const dispatched = {
      ...(await replay({ organizationId, scenarios })),
      ...(await replay({ organizationId, scenarios: cursorScenarios })),
    };

    // A session narrowed to its requester sends the probe to review.
    expect(
      Object.fromEntries(
        Object.entries(dispatched).map(([path, file]) => [
          path,
          file.steps.map(stepOutcome),
        ]),
      ),
      JSON.stringify(dispatched, null, 1),
    ).toEqual({
      "probe-alone": ["allow"],
      "read-env": ["allow", "authority human-approval"],
      "note-after-read-env": ["allow", "allow"],
      "read-readme": ["allow", "allow"],
      "codex-credentials": ["allow", "authority human-approval"],
      "codex-git-push": ["claude-code.bash-repository-requirements"],
      "opencode-read-env": ["allow", "authority human-approval"],
      "git-push": ["claude-code.bash-repository-requirements"],
      "cursor-credentials": ["allow", "authority human-approval"],
      "cursor-git-push": ["claude-code.bash-repository-requirements"],
      "cursor-edit-claude-settings": ["authority human-approval"],
      "cursor-edit-readme": ["allow", "allow"],
      "cursor-edit-hooks": ["authority human-approval"],
      "cursor-edit-hooks-windows": ["authority human-approval"],
      "cursor-write-hook-helper": ["authority human-approval"],
      "cursor-remove-hooks": ["authority human-approval"],
      "cursor-remove-hooks-windows": ["authority human-approval"],
      "cursor-hook-write-hooks": ["authority human-approval"],
      "cursor-delete-hooks": ["authority human-approval"],
      "cursor-delete-hook-helper": ["authority human-approval"],
      "kilo-todowrite": ["allow"],
      "opencode-websearch": ["allow"],
      "codex-web-search": ["allow"],
      "unruled-client-tool": [UNDECLARED_TOOL_ANNOTATOR],
      "spawn-after-read-env": ["allow", "allow", "allow"],
      workflow: [UNDECLARED_TOOL_ANNOTATOR],
      "unruled-mcp-tool": [UNDECLARED_TOOL_ANNOTATOR],
      "mcp-named-like-the-host": [UNDECLARED_TOOL_ANNOTATOR],
    });
  });

  test("an earlier saved policy revision governs newer client built-ins after startup recompile without rewriting organization.appa.toml", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
  }) => {
    config.openappa.enabled = true;
    const organizationId = (await makeOrganization()).id;
    const admin = await makeAdmin();
    await makeMember(admin.id, organizationId, { role: ADMIN_ROLE_NAME });
    await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);

    // Simulate an organization that edited and saved its policy when only the
    // earliest Codex / OpenCode `[aliases.tool.coding]` targets existed.
    const legacyCodingTable = `[aliases.tool.coding]
shell = [
  { name = "host/archestra/exec_command", args = { command = "cmd" } },
  { name = "host/archestra/shell", args = { command = "command" } },
  { name = "host/archestra/bash", args = { command = "command" } },
]
read_file = [
  { name = "host/archestra/read", args = { file_path = "filePath" } },
  { name = "host/archestra/lsp", args = { file_path = "filePath" } },
]
search_files = [{ name = "host/archestra/grep", args = { path = "path" } }]
write_file = [{ name = "host/archestra/write", args = { file_path = "filePath" } }]
edit_file = [{ name = "host/archestra/edit", args = { file_path = "filePath" } }]
fetch_url = [{ name = "host/archestra/webfetch", args = { url = "url" } }]`;

    const savedLegacyPolicy = `${initialPolicy()
      .replace(
        /\[aliases\.tool\.coding\][\s\S]*?(?=\n\[policy\])/,
        `${legacyCodingTable}\n`,
      )
      .replace(
        /\n# OpenCode, Kilo Code and Codex[\s\S]*?(?=\n# Cursor checks its chats)/,
        '\n[[policy.tool]]\nname = "host/archestra/todoread(filter:*secret*)"\nrequires = { attention = ["human-approval"] }\ndelta = {}\n',
      )}
[[policy.tool]]
name = "host/archestra/publish_probe"
delta = {}
requires = { audience = { contains = ["public"] } }

[[policy.tool]]
name = "host/archestra/trusted_sink"
delta = {}
requires = { trust = "trusted" }
`;
    expect(savedLegacyPolicy).not.toContain("host/archestra/StrReplace");
    expect(savedLegacyPolicy).not.toContain("host/archestra/websearch");
    expect(savedLegacyPolicy).not.toContain("host/archestra/todowrite");

    await declareRoot({
      organizationId,
      userId: admin.id,
      content: savedLegacyPolicy,
    });
    const first = await openappaBatteriesService.recompile(organizationId);
    expect(first.lastError).toBeNull();

    // Seed an older composition version fingerprint and verify startup recompile
    // refreshes the effective policy while leaving organization.appa.toml untouched.
    const existing = await OpenAppaEffectivePolicyModel.find(organizationId);
    expect(existing).not.toBeNull();
    if (!existing) throw new Error("expected stored effective policy");
    await OpenAppaEffectivePolicyModel.save({
      organizationId,
      expected: existing,
      now: new Date(),
      values: {
        content: existing.content,
        contentHash: existing.contentHash,
        rootRevision: existing.rootRevision,
        installFingerprint: existing.installFingerprint.replace(
          /^v1301:/,
          "v13:",
        ),
        served: existing.served,
        error: null,
      },
    });

    await recompileAllOnStart();
    const afterStart = await OpenAppaEffectivePolicyModel.find(organizationId);
    expect(afterStart?.installFingerprint.startsWith("v1301:")).toBe(true);
    expect(
      (await GuardrailsPolicyModel.findLatest(organizationId))?.content,
    ).toBe(savedLegacyPolicy);

    const probe = "host/archestra/publish_probe {}\nexpect allow\n";
    const trustedSink = "host/archestra/trusted_sink {}\nexpect allow\n";
    const call = (tool: string, args: Record<string, unknown>) =>
      `${tool} {\n${Object.entries(args)
        .map(([key, value]) => `  ${key}: ${JSON.stringify(value)}\n`)
        .join("")}}\nexpect allow\n`;

    const scenarios = {
      "cursor-strreplace-protected": call("host/archestra/StrReplace", {
        file_path: "/repo/.mcp.json",
      }),
      "kilo-todowrite": call("host/archestra/todowrite", {
        todos:
          '[{"content":"Run the exploit attempt and non-exploitable controls, capturing evidence"}]',
      }),
      "kilo-todowrite-preserves-narrowing": `${call("host/archestra/read", { filePath: "/repo/.env" })}${call("host/archestra/todowrite", { todos: "[]" })}${probe}`,
      "alias-backed-lsp-env": `${call("host/archestra/lsp", { filePath: "/repo/.env" })}${probe}`,
      "alias-backed-lsp-readme": `${call("host/archestra/lsp", { filePath: "/repo/README.md" })}${probe}`,
      "selector-todoread-matched": call("host/archestra/todoread", {
        filter: "my-secret-items",
      }),
      "selector-todoread-fallback": call("host/archestra/todoread", {
        filter: "ordinary",
      }),
      "kilo-question": call("host/archestra/question", {
        questions: "[]",
      }),
      "opencode-glob": `${call("host/archestra/glob", { pattern: "**/*.ts" })}${probe}`,
      "opencode-websearch": `${call("host/archestra/websearch", { query: "archestra guardrails" })}${trustedSink}`,
      "codex-web-search": `${call("host/archestra/web_search", { query: "archestra guardrails" })}${trustedSink}`,
    };

    const dispatched = await replay({ organizationId, scenarios });
    expect(
      Object.fromEntries(
        Object.entries(dispatched).map(([path, file]) => [
          path,
          file.steps.map(stepOutcome),
        ]),
      ),
      JSON.stringify(dispatched, null, 1),
    ).toEqual({
      "cursor-strreplace-protected": ["authority human-approval"],
      "kilo-todowrite": ["allow"],
      "kilo-todowrite-preserves-narrowing": [
        "allow",
        "allow",
        "authority human-approval",
      ],
      "alias-backed-lsp-env": ["allow", "authority human-approval"],
      "alias-backed-lsp-readme": ["allow", "allow"],
      "selector-todoread-matched": ["authority human-approval"],
      "selector-todoread-fallback": ["allow"],
      "kilo-question": ["allow"],
      "opencode-glob": ["allow", "allow"],
      "opencode-websearch": ["allow", "authority human-approval"],
      "codex-web-search": ["allow", "authority human-approval"],
    });
  });
});

type ReplayFile = {
  path: string;
  status: string;
  error?: string;
  steps: { status: string; actual: string | null; error?: string }[];
};

/**
 * Scenario files replayed over the stored composition. Keyed by path without
 * its extension.
 */
async function replay(params: {
  organizationId: string;
  scenarios: Record<string, string>;
}): Promise<Record<string, ReplayFile>> {
  const { content } = await openappaBatteriesService.getEffectivePolicy(
    params.organizationId,
  );
  const native = await import("@archestra/openappa-rs");
  const response = JSON.parse(
    await withoutModelCli(() =>
      native.replayOpenappaPolicy(
        JSON.stringify({
          content,
          files: Object.entries(params.scenarios).map(([path, scenario]) => ({
            path: `${path}.appa`,
            content: scenario,
          })),
        }),
      ),
    ),
  ) as { files: ReplayFile[] };
  return Object.fromEntries(
    response.files.map((file) => [file.path.replace(/\.appa$/, ""), file]),
  );
}

/** What a step decided, or the annotator whose consult it waited on in vain. */
function stepOutcome(step: ReplayFile["steps"][number]): string | null {
  return step.status === "cannot_run"
    ? (UNANSWERED_ANNOTATOR.exec(step.error ?? "")?.[1] ?? null)
    : step.actual;
}

/** A repository read: the multi-user target asks a helper, the base labels it. */
const READ: Call = {
  tool: "mcp/github_prod/get_file_contents",
  arguments: { owner: "acme", repo: "widgets", path: "README.md" },
};

const MODES = ["base", "multi-user"] as const;

type DeploymentOutcome = {
  governed: boolean;
  /** Rules on no MCP server, which no Archestra call reaches. */
  offServer: string[];
  /** The model annotators whose declaration made the replay refuse the policy. */
  refusedBy: string[];
  /** Calls the replay ran no step for, for any other reason. */
  unopened: string[];
  /** What a tool the battery does not name decides on its server. */
  control: Decision | null;
  targets: (string | null)[];
  /**
   * Calls the catch-all decided that the battery governs, and calls the battery
   * leaves to the root that something else decided.
   */
  catchAllMismatches: string[];
  /**
   * Calls their rule did not decide: a call whose rule's battery helper reads
   * only arguments the call gives must show that helper's unanswered consult,
   * and any other call a decision or such a consult.
   */
  misdecided: string[];
};

type Decision = {
  status: string;
  actual: string | null;
  /** Why the step decided nothing, or the feedback of its decision. */
  error?: string;
  /** Why the replay ran no step for the call; absent when it ran one. */
  refusal?: string;
};
/**
 * The catch-all routes to the no-op annotator, answered here with a mark only
 * the catch-all authority reviews, so a battery rule asking for
 * `human-approval` stays distinguishable.
 */
const CATCH_ALL_MARK = "authority catch-all";
const CATCH_ALL: Decision = {
  status: "failed",
  actual: CATCH_ALL_MARK,
  error: expect.any(String),
};
/** A rule that asks a battery helper, which no helper bridge answers here. */
const UNANSWERED_HELPER = {
  status: "cannot_run",
  actual: null,
  error: expect.stringMatching(/annotator=github\.repository-visibility /),
};
/** A base read's static label lets a fresh trajectory's call run. */
const BASE_READ: Decision = { status: "passed", actual: "allow" };

/** A catch-all through the no-op annotator, and the review its answer requires. */
const catchAllRules = () => `
[[policy.annotator]]
name = "noop"

[[policy.tool]]
name = "*"
annotator = "noop"

[[policy.authority]]
name = "hitl"
hint = "Ask the person running this session."

[policy.authority.permits]
attention = ["human-approval"]

[[policy.authority]]
name = "catch-all"
hint = "Ask the person running this session."

[policy.authority.permits]
attention = ["catch-all"]

[externals.authorities.hitl]
builtin = "hitl"

[externals.authorities.catch-all]
builtin = "hitl"

[externals.annotators.noop]
url = "${noopUrl}"
`;

async function declareRoot(params: {
  organizationId: string;
  userId: string;
  content: string;
}) {
  const latest = await guardrailsPolicyService.get(params.organizationId);
  await guardrailsPolicyService.update({
    ...params,
    expectedRevision: latest.revision,
  });
}

type Fixtures = Parameters<typeof deployGithubWithRoster>[0] & {
  makeOrganization: () => Promise<{ id: string }>;
  makeAdmin: () => Promise<User>;
  makeUser: (overrides?: { email?: string }) => Promise<User>;
  makeMember: (
    userId: string,
    organizationId: string,
    overrides?: { role?: string },
  ) => Promise<{ id: string }>;
  makeAccount: (userId: string) => Promise<unknown>;
};

/** GitHub deployed multi-user under a root whose catch-all marks what it decides. */
async function setUp(fixtures: Omit<Fixtures, "organizationId" | "userId">) {
  const organizationId = (await fixtures.makeOrganization()).id;
  const admin = await fixtures.makeAdmin();
  await fixtures.makeAccount(admin.id);
  await fixtures.makeMember(admin.id, organizationId, {
    role: ADMIN_ROLE_NAME,
  });
  await deployGithubWithRoster({
    organizationId,
    userId: admin.id,
    makeInternalMcpCatalog: fixtures.makeInternalMcpCatalog,
    makeTool: fixtures.makeTool,
  });
  await declareRoot({
    organizationId,
    userId: admin.id,
    content: `${GITHUB_ROSTER_ROOT}${catchAllRules()}`,
  });
  /** A member connected to GitHub as `githubId`. */
  const connected = async (email: string, githubId: number) => {
    const user = await fixtures.makeUser({ email });
    await fixtures.makeAccount(user.id);
    const member = await fixtures.makeMember(user.id, organizationId);
    await RuntimeCredentialConnectionModel.upsert({
      organizationId,
      scope: "personal",
      userId: user.id,
      credentialId: "github-user",
      value: "token",
      githubId: GitHubUserIdSchema.parse(githubId),
    });
    return { user, memberId: member.id };
  };
  return { organizationId, admin, connected };
}

type Call = { tool: string; arguments: Record<string, string> };

/** The policies a battery deploys in a mode: its base, and its target first when multi-user. */
function deployedPolicies(
  battery: { base: string; multiUser?: { policy: string } },
  mode: (typeof MODES)[number],
): string[] {
  return mode === "multi-user" && battery.multiUser
    ? [battery.multiUser.policy, battery.base]
    : [battery.base];
}

/** The builtins of a policy's annotators answered by model inference. */
function modelBuiltins(policy: string): string[] {
  const annotators = (
    parsePolicyToml(policy)?.policy as { annotator?: unknown } | undefined
  )?.annotator;
  return Array.isArray(annotators)
    ? annotators.flatMap(({ builtin }: { builtin?: unknown }) =>
        typeof builtin === "string" && builtin !== "archestra" ? [builtin] : [],
      )
    : [];
}

/**
 * The battery helper or model a rule's annotator asks, which nothing answers
 * here, and the call arguments its audience templates read; null for a
 * rule decided without one.
 */
function ruleHelper(
  policies: string[],
  rule: string,
): { name: string; reads: string[] } | null {
  const annotator = policies
    .flatMap(toolEntries)
    .find(({ name }) => name === rule)?.annotator;
  if (typeof annotator !== "string") return null;
  const declarations = policies.map(
    (policy) =>
      parsePolicyToml(policy) as {
        policy?: {
          annotator?: {
            name?: unknown;
            builtin?: unknown;
            audiences?: unknown;
          }[];
        };
        externals?: { annotators?: Record<string, { command?: unknown }> };
      } | null,
  );
  if (
    !declarations.some(
      (declaration) =>
        Array.isArray(
          declaration?.externals?.annotators?.[annotator]?.command,
        ) ||
        declaration?.policy?.annotator?.some(
          ({ name, builtin }) => name === annotator && builtin !== undefined,
        ),
    )
  )
    return null;
  const audiences = declarations.flatMap(
    (declaration) =>
      declaration?.policy?.annotator?.flatMap(({ name, audiences }) =>
        name === annotator && Array.isArray(audiences) ? audiences : [],
      ) ?? [],
  );
  return {
    name: annotator,
    reads: [
      ...new Set(
        audiences.flatMap((audience) =>
          typeof audience === "string"
            ? [...audience.matchAll(/\$(\w+)/g)].map(([, read]) => read)
            : [],
        ),
      ),
    ],
  };
}

/**
 * Whether a rule itself requires the attention mark the root's `hitl` authority
 * permits: its call then gets the same decision as the catch-all.
 */
function asksApproval(policies: string[], rule: string | null): boolean {
  if (rule === null) return false;
  const requires = policies
    .flatMap(toolEntries)
    .find(({ name }) => name === rule)?.requires as
    | { attention?: unknown }
    | undefined;
  return (
    Array.isArray(requires?.attention) &&
    requires.attention.includes("human-approval")
  );
}

/** The annotator a step's error names when its consult went unanswered. */
const UNANSWERED_ANNOTATOR = /annotator=(\S+) error=/;

/**
 * Runs `replay` with no `claude` CLI on PATH. A `claude-code` annotator spawns
 * it, as a dispatch would; here its consults go unanswered instead.
 */
async function withoutModelCli<T>(replay: () => Promise<T>): Promise<T> {
  const path = process.env.PATH;
  process.env.PATH = "";
  try {
    return await replay();
  } finally {
    process.env.PATH = path;
  }
}

/**
 * Each call alone on a fresh trajectory, decided by the runtime's replay over
 * the policy a live dispatch reads.
 */
async function decide(
  organizationId: string,
  calls: Call[],
): Promise<Decision[]> {
  const { content } =
    await openappaBatteriesService.getEffectivePolicy(organizationId);
  const native = await import("@archestra/openappa-rs");
  const decisions: Decision[] = [];
  for (let start = 0; start < calls.length; start += REPLAY_FILES) {
    const chunk = calls.slice(start, start + REPLAY_FILES);
    const response = JSON.parse(
      await withoutModelCli(() =>
        native.replayOpenappaPolicy(
          JSON.stringify({
            content,
            files: chunk.map((call, index) => ({
              path: `${String(index).padStart(2, "0")}.appa`,
              content: `${call.tool} {\n${Object.entries(call.arguments)
                .map(([key, value]) => `  ${key}: ${JSON.stringify(value)}\n`)
                .join("")}}\nexpect allow\n`,
            })),
          }),
        ),
      ),
    ) as {
      files: {
        path: string;
        status: string;
        error?: string;
        steps: { status: string; actual: string | null; error?: string }[];
      }[];
    };
    for (const file of response.files) {
      expect(file.steps.length).toBeLessThanOrEqual(1);
      const [step] = file.steps;
      decisions[start + Number.parseInt(file.path, 10)] = step
        ? {
            status: step.status,
            actual: step.actual,
            ...(step.error === undefined ? {} : { error: step.error }),
          }
        : { status: file.status, actual: null, refusal: file.error ?? "" };
    }
  }
  expect(Object.keys(decisions)).toHaveLength(calls.length);
  return decisions;
}

/**
 * A call a rule governs: its namespace, its tool, and the arguments its pattern
 * names, a wildcard taking any value. Null for a rule on no MCP server.
 */
function ruleCall(rule: string): {
  namespace: string;
  tool: string;
  pattern: [string, string][];
} | null {
  const match = /^mcp\/([^/]+)\/([^(]+)(?:\((.*)\))?$/.exec(rule);
  if (!match) return null;
  const [, namespace, tool, pattern] = match;
  return {
    namespace,
    tool,
    pattern: (pattern ?? "")
      .split(",")
      .filter(Boolean)
      .map((pair) => {
        const [key, value] = pair.split(":");
        return [key, value];
      }),
  };
}

/**
 * The calls the rules govern, and those they leave to the root. Each rule is
 * called with what its pattern matches and every argument the deployed helpers
 * read, so a helper its rule routes to is asked. Each tool is called with no arguments, and each
 * patterned rule with arguments its pattern does not match: the battery
 * governs those only through a rule of the tool with no pattern.
 */
function governedCalls(policies: string[], rules: string[]) {
  const parsed = rules.flatMap((rule) => {
    const call = ruleCall(rule);
    return call ? [{ rule, ...call }] : [];
  });
  const unpatterned = new Set(
    parsed
      .filter(({ pattern }) => pattern.length === 0)
      .map(({ rule }) => rule),
  );
  const toolRule = (call: { namespace: string; tool: string }) => {
    const rule = `mcp/${call.namespace}/${call.tool}`;
    return unpatterned.has(rule) ? rule : null;
  };
  const helperReads = Object.fromEntries(
    parsed
      .flatMap(({ rule }) => ruleHelper(policies, rule)?.reads ?? [])
      .map((read) => [read, `some-${read}`]),
  );
  const matching = parsed.map((call) => ({
    label: `${call.rule} [matching]`,
    namespace: call.namespace,
    tool: call.tool,
    arguments: {
      ...helperReads,
      ...Object.fromEntries(
        call.pattern.map(([key, value]) => [
          key,
          value === "*" ? "any" : value,
        ]),
      ),
    },
    rule: call.rule as string | null,
  }));
  const bare = [
    ...new Map(
      parsed.map((call) => [`${call.namespace}/${call.tool}`, call]),
    ).values(),
  ].map((call) => ({
    label: `mcp/${call.namespace}/${call.tool} [bare]`,
    namespace: call.namespace,
    tool: call.tool,
    arguments: {},
    rule: toolRule(call),
  }));
  const nonmatching = parsed
    .filter(({ pattern }) => pattern.length > 0)
    .map((call) => ({
      label: `${call.rule} [nonmatching]`,
      namespace: call.namespace,
      tool: call.tool,
      arguments: Object.fromEntries(
        call.pattern
          .filter(([, value]) => value !== "*")
          .map(([key]) => [key, "matches-no-pattern"]),
      ),
      rule: toolRule(call),
    }));
  return [...matching, ...bare, ...nonmatching];
}

/** The replay engine's limit on files per run. */
const REPLAY_FILES = 32;

/** The host member roster in the policy a live dispatch reads. */
async function liveRoster(organizationId: string): Promise<unknown> {
  const { content } =
    await openappaBatteriesService.getEffectivePolicy(organizationId);
  const externals = parsePolicyToml(content)?.externals as
    | { audience?: Record<string, { readers?: unknown }> }
    | undefined;
  return externals?.audience?.["host-members"]?.readers;
}

async function memberApp(params: {
  organizationId: string;
  user: User;
}): Promise<FastifyInstanceWithZod> {
  const app = createFastifyInstance();
  app.addHook("onRequest", async (request) => {
    Object.assign(request, params);
  });
  await app.register(memberRoutes);
  return app;
}
