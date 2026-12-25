import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ADMIN_ROLE_NAME, ARCHESTRA_MCP_CATALOG_ID } from "@archestra/shared";
import { vi } from "vitest";
import config from "@/config";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import McpServerModel from "@/models/mcp-server";
import OpenAppaBatteryInstallModel from "@/models/openappa-battery-install";
import RuntimeCredentialConnectionModel from "@/models/runtime-credential-connection";
import RuntimeCredentialDefinitionModel from "@/models/runtime-credential-definition";
import SecretModel from "@/models/secret";
import TeamModel from "@/models/team";
import ToolModel from "@/models/tool";
import UserModel from "@/models/user";
import { openappaBatteriesService } from "@/openappa/batteries";
import { openappaDeclarations } from "@/openappa/declarations";
import { withDraftHelperSources } from "@/openappa/draft-helper-sources";
import { openappaHelperBridge } from "@/openappa/helper-bridge";
import type { RefreshGrant } from "@/openappa/personal-credential";
import { OPENAPPA_HELPERS_PREFIX } from "@/routes/route-paths";
import { sandboxRuntimeService } from "@/sandbox-runtime/sandbox-runtime-service";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { InsertInternalMcpCatalog } from "@/types";
import routes from "./openappa-helpers.routes";

const CREDENTIAL_VALUE = "gh-token-value-under-test";

const envelope = {
  version: 1,
  kind: "annotation",
  annotator: "github.repository-visibility",
  arguments: { owner: "example", repo: "widgets" },
};

describe("battery helper bridge", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let userId: string;
  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    organizationId = (await makeOrganization()).id;
    userId = (await makeUser()).id;
    await makeMember(userId, organizationId, { role: ADMIN_ROLE_NAME });
    config.openappa.enabled = true;
    app = createFastifyInstance();
    await app.register(routes);
  });
  afterEach(async () => {
    await app.close();
    // This file shares its worker with the rest of the mock-free project, so a
    // sandbox spy left standing would serve the next file's tests too.
    vi.restoreAllMocks();
  });

  const consult = (params: {
    installId: string;
    externalName?: string;
    authorization?: string;
    remoteAddress?: string;
    payload?: unknown;
    /** The person the runtime says the session acts for. */
    principal?: string;
  }) =>
    app.inject({
      method: "POST",
      url: `${OPENAPPA_HELPERS_PREFIX}/${params.installId}/${params.externalName ?? "github.repository-visibility"}`,
      headers:
        params.authorization === undefined
          ? {}
          : {
              authorization: params.authorization,
              ...(params.principal && { "x-appa-principal": params.principal }),
            },
      remoteAddress: params.remoteAddress ?? "127.0.0.1",
      payload: params.payload ?? envelope,
    });
  const bridgeBearer = () => `Bearer ${openappaDeclarations.bridgeToken}`;

  const installGithub = async (
    catalogId: string,
    credentialBindings: Record<string, string> = {},
  ) =>
    attach({
      organizationId,
      batteryName: "github",
      catalogId,
      credentialBindings,
    });

  /** An install whose credential resolves, so a consult reaches the sandbox. */
  const installBoundGithub = async (
    makeInternalMcpCatalog: (params: {
      organizationId: string;
    }) => Promise<{ id: string }>,
  ) => {
    await RuntimeCredentialDefinitionModel.create({
      organizationId,
      createdBy: userId,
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
      value: CREDENTIAL_VALUE,
    });
    return installGithub(
      (await makeInternalMcpCatalog({ organizationId })).id,
      { APPA_PROVIDER_GITHUB_TOKEN: "github-token" },
    );
  };

  /** The sandbox is a process boundary; the bridge's own logic stays real. */
  const stubSandbox = (
    result: Pick<
      Awaited<ReturnType<typeof sandboxRuntimeService.runCommand>>,
      "exitCode" | "stdout" | "stderr"
    >,
  ) => {
    vi.spyOn(sandboxRuntimeService, "attach").mockResolvedValue(undefined);
    return vi.spyOn(sandboxRuntimeService, "runCommand").mockResolvedValue({
      ...result,
      durationMs: 1,
      timedOut: false,
      truncated: false,
    });
  };

  test("only the runtime's bearer over loopback reaches a helper", async ({
    makeInternalMcpCatalog,
  }) => {
    const install = await installGithub(
      (await makeInternalMcpCatalog({ organizationId })).id,
    );
    expect((await consult({ installId: install.id })).statusCode).toBe(401);
    expect(
      (
        await consult({
          installId: install.id,
          authorization: "Bearer not-the-bridge-token",
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await consult({
          installId: install.id,
          authorization: bridgeBearer(),
          remoteAddress: "10.0.0.7",
        })
      ).statusCode,
    ).toBe(403);
  });

  test("a rejected caller is turned away before its body is looked at", async ({
    makeInternalMcpCatalog,
  }) => {
    const install = await installGithub(
      (await makeInternalMcpCatalog({ organizationId })).id,
    );
    // A body the consult schema refuses, proven by sending it as the runtime.
    const malformed = ["not", "an", "envelope"];
    expect(
      (
        await consult({
          installId: install.id,
          authorization: bridgeBearer(),
          payload: malformed,
        })
      ).statusCode,
    ).toBe(400);
    // The same body from off-box is turned away on where it came from, not on
    // what it contains: a 400 would mean it was parsed and validated first.
    expect(
      (
        await consult({
          installId: install.id,
          authorization: bridgeBearer(),
          remoteAddress: "10.0.0.7",
          payload: malformed,
        })
      ).statusCode,
    ).toBe(403);
  });

  test("an unknown, removed or helper-less install is not found", async ({
    makeInternalMcpCatalog,
  }) => {
    expect(
      (
        await consult({
          installId: "00000000-0000-0000-0000-000000000000",
          authorization: bridgeBearer(),
        })
      ).statusCode,
    ).toBe(404);
    // A battery whose declaration is gone loses its row, and its helper URL with it.
    const removed = await attach({
      organizationId,
      batteryName: "github",
      catalogId: (await makeInternalMcpCatalog({ organizationId })).id,
      credentialBindings: {},
    });
    await OpenAppaBatteryInstallModel.replaceAll({ organizationId, rows: [] });
    expect(
      (await consult({ installId: removed.id, authorization: bridgeBearer() }))
        .statusCode,
    ).toBe(404);
    const enabled = await installGithub(
      (await makeInternalMcpCatalog({ organizationId })).id,
    );
    expect(
      (
        await consult({
          installId: enabled.id,
          externalName: "no-such-helper",
          authorization: bridgeBearer(),
        })
      ).statusCode,
    ).toBe(404);
  });

  test("a helper whose credential is unbound or has no value answers 409, and one the store fails to resolve 502, never a denial", async ({
    makeInternalMcpCatalog,
  }) => {
    const unbound = await installGithub(
      (await makeInternalMcpCatalog({ organizationId })).id,
    );
    expect(
      (await consult({ installId: unbound.id, authorization: bridgeBearer() }))
        .statusCode,
    ).toBe(409);
    await RuntimeCredentialDefinitionModel.create({
      organizationId,
      createdBy: userId,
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
    const bound = await installGithub(
      (await makeInternalMcpCatalog({ organizationId })).id,
      { APPA_PROVIDER_GITHUB_TOKEN: "github-token" },
    );
    // Defined but no organization value stored yet.
    expect(
      (await consult({ installId: bound.id, authorization: bridgeBearer() }))
        .statusCode,
    ).toBe(409);
    // A secret store outage can pass, so the runtime retries it.
    vi.spyOn(RuntimeCredentialDefinitionModel, "find").mockRejectedValue(
      new Error("secret store unavailable"),
    );
    expect(
      (await consult({ installId: bound.id, authorization: bridgeBearer() }))
        .statusCode,
    ).toBe(502);
  });

  test("a failed consult reports why it failed and with which exit status", async ({
    makeInternalMcpCatalog,
  }) => {
    const install = await installBoundGithub(makeInternalMcpCatalog);
    stubSandbox({ exitCode: 3, stdout: "", stderr: "traceback" });

    const outcome = await openappaHelperBridge.consult({
      installId: install.id,
      externalName: "github.repository-visibility",
      request: JSON.stringify(envelope),
    });

    expect(outcome).toMatchObject({
      kind: "failed",
      reason: "the helper exited with status 3",
      exitStatus: 3,
    });
  });

  test("the last line a helper wrote to stderr is passed through as X-Appa-Diagnostics", async ({
    makeInternalMcpCatalog,
  }) => {
    const install = await installBoundGithub(makeInternalMcpCatalog);
    const cases = [
      {
        result: {
          exitCode: 3,
          stdout: "",
          stderr: "starting\nrate limited\n\n",
        },
        status: 502,
        diagnostics: "rate limited",
      },
      {
        result: {
          exitCode: 0,
          stdout: JSON.stringify({ version: 1, answer: {} }),
          stderr: "cache miss",
        },
        status: 200,
        diagnostics: "cache miss",
      },
      { result: { exitCode: 3, stdout: "", stderr: "" }, status: 502 },
    ];
    for (const { result, status, diagnostics } of cases) {
      stubSandbox(result);
      const response = await consult({
        installId: install.id,
        authorization: bridgeBearer(),
      });
      expect(response.statusCode).toBe(status);
      expect(response.headers["x-appa-diagnostics"]).toBe(diagnostics);
      vi.restoreAllMocks();
    }
  });

  test("a last stderr line that is not a whole, valid header value is dropped", async ({
    makeInternalMcpCatalog,
  }) => {
    const install = await installBoundGithub(makeInternalMcpCatalog);
    for (const stderr of [
      "carriage\rreturn",
      "not latin1: \u{1F4A5}",
      `short\n${"a".repeat(9 * 1024)}`,
    ]) {
      stubSandbox({ exitCode: 3, stdout: "", stderr });
      const response = await consult({
        installId: install.id,
        authorization: bridgeBearer(),
      });
      expect(response.statusCode).toBe(502);
      expect(response.headers["x-appa-diagnostics"]).toBeUndefined();
      vi.restoreAllMocks();
    }
  });

  test("the bound credential reaches the helper's environment and nothing else", async ({
    makeInternalMcpCatalog,
  }) => {
    const install = await installBoundGithub(makeInternalMcpCatalog);
    const run = stubSandbox({
      exitCode: 0,
      stdout: JSON.stringify({ version: 1, answer: {} }),
      stderr: "",
    });

    expect(
      (await consult({ installId: install.id, authorization: bridgeBearer() }))
        .statusCode,
    ).toBe(200);

    const params = run.mock.calls[0]?.[0];
    expect(params?.secretEnv).toEqual([
      { name: "APPA_PROVIDER_GITHUB_TOKEN", value: CREDENTIAL_VALUE },
    ]);
    expect(params?.timeoutSeconds).toBe(10);
    expect(params?.command).toMatch(/^APPA_CONSULT_TIMEOUT_MS=10000 /);
    // Everything the run carries besides the secret channel: the mounted
    // battery files, the command, the envelope on stdin.
    const { secretEnv: _secret, ...rest } = params ?? {};
    expect(JSON.stringify(rest)).not.toContain(CREDENTIAL_VALUE);
  });

  test("a helper over its limit is a timeout here before the runtime stops waiting", async ({
    makeInternalMcpCatalog,
  }) => {
    const install = await installBoundGithub(makeInternalMcpCatalog);
    const run = stubSandbox({ exitCode: 0, stdout: "{}", stderr: "" });
    const ended = {
      exitCode: 124,
      stdout: "",
      stderr: "",
      durationMs: 1,
      timedOut: true,
      truncated: false,
    };
    const ask = () =>
      consult({ installId: install.id, authorization: bridgeBearer() });

    // The sandbox ends the script at its own limit.
    run.mockResolvedValueOnce(ended);
    expect((await ask()).statusCode).toBe(504);
    const scriptMs = (run.mock.calls[0]?.[0]?.timeoutSeconds ?? 0) * 1000;

    // The sandbox itself does not come back.
    let end!: (value: typeof ended) => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    run.mockImplementationOnce(() => {
      started();
      return new Promise<typeof ended>((resolve) => {
        end = resolve;
      });
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let settled = false;
      const response = ask().finally(() => {
        settled = true;
      });
      await entered;
      await vi.advanceTimersByTimeAsync(scriptMs);
      expect(settled).toBe(false);
      const source = readFileSync(
        new URL(
          "../../../../archestra-rs/openappa-rs/src/policy.rs",
          import.meta.url,
        ),
        "utf8",
      );
      const runtimeMs = Number(
        source
          .match(
            /CONSULT_TIMEOUT: Duration = Duration::from_millis\(([\d_]+)\)/,
          )?.[1]
          .replaceAll("_", ""),
      );
      await vi.advanceTimersByTimeAsync(runtimeMs - scriptMs - 1);
      expect((await response).statusCode).toBe(504);
    } finally {
      vi.useRealTimers();
      end(ended);
    }
  });

  test("a draft battery's helper answers with the credential its draft binds, only while the replay that registered it runs", async ({
    makeInternalMcpCatalog,
  }) => {
    // The bound install only stores the organization credential; the draft
    // names no install row.
    const install = await installBoundGithub(makeInternalMcpCatalog);
    await OpenAppaBatteryInstallModel.replaceAll({ organizationId, rows: [] });
    const run = stubSandbox({
      exitCode: 0,
      stdout: JSON.stringify({ version: 1, answer: {} }),
      stderr: "",
    });

    const draftId = await withDraftHelperSources(async (register) => {
      const id = register({
        organizationId,
        batteryName: "github",
        packageHash: null,
        target: "multi-user",
        catalogIds: [],
        credentialBindings: { APPA_PROVIDER_GITHUB_TOKEN: "github-token" },
      });
      expect(
        (await consult({ installId: id, authorization: bridgeBearer() }))
          .statusCode,
      ).toBe(200);
      return id;
    });

    expect(run.mock.calls[0]?.[0]?.secretEnv).toEqual([
      { name: "APPA_PROVIDER_GITHUB_TOKEN", value: CREDENTIAL_VALUE },
    ]);
    expect(
      (await consult({ installId: draftId, authorization: bridgeBearer() }))
        .statusCode,
    ).toBe(404);
    expect(
      (await consult({ installId: install.id, authorization: bridgeBearer() }))
        .statusCode,
    ).toBe(404);
  });

  describe("a helper that acts for each person", () => {
    const OWN = "APPA_PROVIDER_ACME_TOKEN";
    const URL_VARIABLE = "APPA_PROVIDER_ACME_URL";
    const SHARED = "APPA_PROVIDER_ACME_SHARED_TOKEN";
    const answered = {
      exitCode: 0,
      stdout: JSON.stringify({ version: 1, answer: {} }),
      stderr: "",
    };

    const uploadAcme = async (
      sharedServesAll: boolean,
      /**
       * What reads each person's own key for a question that names no tool:
       * a script that lists an audience's members, or the check of a call
       * that is sent one argument of the call and not its name.
       */
      namesNoTool: "nothing" | "audience" | "check" = "nothing",
      /** A sanitizer of a result reads each person's own key too. */
      cleansResults = false,
    ) => {
      const listsAudience = namesNoTool === "audience";
      const cleaner = cleansResults
        ? `[[policy.sanitizer]]\nname = "acme.clean"\non = ["tool_output"]\n[policy.sanitizer.permits]\ntrust = { from = "suspicious", to = "trusted" }\n[policy.deployment]\nconfined_results = ["mcp/acme/own"]\n`
        : "";
      const cleanerBinding = cleansResults
        ? `[externals.sanitizers."acme.clean"]\ncommand = ["python3", "look.py"]\nprincipal_token_env = "${OWN}"\ntoken_env = ["${URL_VARIABLE}", "${SHARED}"]\n`
        : "";
      const annotators = ["acme.own", "acme.address", "acme.everyone"];
      const declared = annotators
        .map(
          (name) =>
            `[[policy.annotator]]\nname = "${name}"\n${name === "acme.own" && namesNoTool === "check" ? `inputs = { subject = "$tool_call.arguments.id" }\n` : ""}ranks = ["suspicious"]\naudiences = ["self"]\n[[policy.tool]]\nname = "mcp/acme/${name.slice(5)}"\n${name === "acme.own" && namesNoTool === "check" ? `parameters = { type = "object", properties = { id = { type = "string" } }, required = ["id"] }\n` : ""}annotator = "${name}"\n`,
        )
        .join("");
      const base = "[policy]\nversion = 2\n";
      const { contentHash } = await openappaBatteriesService.uploadPackage({
        userId,
        organizationId,
        name: "acme",
        files: [
          {
            path: "appa-package.toml",
            text: `schema = 1\nname = "acme"\ndescription = "Acme"\n[battery]\npolicy = "appa.toml"\nhosts = []\nnamespaces = ["acme"]\nhelpers = ["look.py"]\n[battery.targets.single-user]\npolicy = "single-user.toml"\n[battery.targets.multi-user]\npolicy = "multi-user.toml"\noptional_credentials = ["${SHARED}"]\n`,
          },
          { path: "appa.toml", text: base },
          { path: "single-user.toml", text: base },
          { path: "look.py", text: "print('{}')\n" },
          {
            path: "multi-user.toml",
            text: `${base}${declared}${cleaner}${cleanerBinding}[externals.annotators."acme.own"]\ncommand = ["python3", "look.py"]\nprincipal_token_env = "${OWN}"\ntoken_env = ["${URL_VARIABLE}", "${SHARED}"]\n${sharedServesAll ? `principal_token_fallback = "${SHARED}"\n` : ""}[externals.annotators."acme.address"]\ncommand = ["python3", "look.py"]\nprincipal = true\n[externals.annotators."acme.everyone"]\ncommand = ["python3", "look.py"]\ntoken_env = "${URL_VARIABLE}"\n${listsAudience ? `[externals.audience.acme]\ncommand = ["python3", "look.py"]\nprincipal_token_env = "${OWN}"\ntoken_env = ["${URL_VARIABLE}", "${SHARED}"]\n${sharedServesAll ? `principal_token_fallback = "${SHARED}"\n` : ""}selectors = [{ template = "members" }]\n` : ""}`,
          },
        ],
      });
      return contentHash;
    };

    const shareKey = async (key: string, value: string) => {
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
        value,
      });
    };

    const installAcme = async (
      catalogId: string,
      credentialBindings: Record<string, string> = {
        [URL_VARIABLE]: "acme-url",
      },
      sharedServesAll = false,
    ) => {
      await shareKey("acme-url", "https://acme.example");
      return attach({
        organizationId,
        batteryName: "acme",
        catalogId,
        packageHash: await uploadAcme(sharedServesAll),
        credentialBindings,
      });
    };

    test("gets that person's own key and address, and nobody else's", async ({
      makeInternalMcpCatalog,
      makeUser,
      makeMember,
      makeSecret,
      makeMcpServer,
    }) => {
      const catalogId = (await makeInternalMcpCatalog({ organizationId })).id;
      const install = await installAcme(catalogId);
      const connect = async (access_token: string) => {
        const user = await makeUser();
        await makeMember(user.id, organizationId);
        await makeMcpServer({
          catalogId,
          ownerId: user.id,
          scope: "personal",
          secretId: (await makeSecret({ secret: { access_token } })).id,
        });
        return user.email;
      };
      const alice = await connect("key-of-alice");
      const bob = await connect("key-of-bob");
      const run = stubSandbox(answered);

      const responses = await Promise.all(
        [alice, bob].map((principal) =>
          consult({
            installId: install.id,
            externalName: "acme.own",
            authorization: bridgeBearer(),
            principal,
          }),
        ),
      );

      expect(responses.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
      const ran = run.mock.calls.map(([params]) => ({
        env: Object.fromEntries(
          (params.secretEnv ?? []).map(({ name, value }) => [name, value]),
        ),
        command: params.command,
      }));
      for (const [email, key] of [
        [alice, "key-of-alice"],
        [bob, "key-of-bob"],
      ]) {
        const own = ran.filter(({ command }) => command.includes(email));
        expect(own).toHaveLength(1);
        // The shared key nobody bound is absent, and the address is no secret:
        // the sandbox would mask it in the answer.
        expect(own[0]?.env).toEqual({
          [OWN]: key,
          [URL_VARIABLE]: "https://acme.example",
        });
        expect(own[0]?.command).toContain(`APPA_PRINCIPAL='${email}' `);
      }
    });

    test("does not run for a person without a connection of their own, whatever else is connected", async ({
      makeInternalMcpCatalog,
      makeSecret,
      makeMcpServer,
      makeTeam,
      makeUser,
    }) => {
      const catalogId = (await makeInternalMcpCatalog({ organizationId })).id;
      await shareKey("acme-shared", "shared-key");
      const install = await installAcme(catalogId, {
        [URL_VARIABLE]: "acme-url",
        [SHARED]: "acme-shared",
      });
      const { email } = (await UserModel.getById(userId)) ?? {};
      const stranger = (await makeUser()).email;
      const secretId = (await makeSecret()).id;
      // A team's connection, even one this person made, is not theirs.
      await makeMcpServer({
        catalogId,
        ownerId: userId,
        scope: "team",
        teamId: (await makeTeam(organizationId, userId)).id,
        secretId,
      });
      const run = stubSandbox(answered);
      const ask = async (principal?: string) => {
        const response = await consult({
          installId: install.id,
          externalName: "acme.own",
          authorization: bridgeBearer(),
          principal,
        });
        expect(response.statusCode).toBe(200);
        return response.json();
      };

      expect(await ask(email)).toEqual({
        version: 1,
        refusal: { principal: { credential_missing: OWN } },
      });
      for (const nobody of [undefined, stranger, email?.toUpperCase()])
        expect(await ask(nobody)).toEqual({
          version: 1,
          refusal: { principal: "unknown" },
        });
      expect(run).not.toHaveBeenCalled();

      // The shared key arrives beside the person's own once they connect.
      await makeMcpServer({
        catalogId,
        ownerId: userId,
        scope: "personal",
        secretId: (
          await makeSecret({ secret: { raw_access_token: "Bearer own-key" } })
        ).id,
      });
      expect(await ask(email)).toEqual({ version: 1, answer: {} });
      expect(run.mock.calls[0]?.[0]?.secretEnv).toEqual(
        expect.arrayContaining([
          { name: OWN, value: "own-key" },
          { name: SHARED, value: "shared-key" },
        ]),
      );
    });

    test("runs on the shared key for a person without their own, where the battery says it may", async ({
      makeInternalMcpCatalog,
      makeSecret,
      makeMcpServer,
      makeUser,
    }) => {
      const catalogId = (await makeInternalMcpCatalog({ organizationId })).id;
      await shareKey("acme-shared", "shared-key");
      const install = await installAcme(
        catalogId,
        { [URL_VARIABLE]: "acme-url", [SHARED]: "acme-shared" },
        true,
      );
      const email = (await UserModel.getById(userId))?.email;
      const run = stubSandbox(answered);
      const ask = async (principal?: string) =>
        (
          await consult({
            installId: install.id,
            externalName: "acme.own",
            authorization: bridgeBearer(),
            principal,
          })
        ).json();
      const keysOf = (call: number) =>
        run.mock.calls[call]?.[0]?.secretEnv?.map(({ name }) => name);

      expect(await ask(email)).toEqual({ version: 1, answer: {} });
      expect(keysOf(0)).toContain(SHARED);
      expect(keysOf(0)).not.toContain(OWN);
      expect(run.mock.calls[0]?.[0]?.command).toContain(
        `APPA_PRINCIPAL='${email}' `,
      );

      // The shared key speaks for members only.
      expect(await ask((await makeUser()).email)).toEqual({
        version: 1,
        refusal: { principal: "unknown" },
      });
      expect(run).toHaveBeenCalledTimes(1);

      // Once they connect, their own key is passed too.
      await makeMcpServer({
        catalogId,
        ownerId: userId,
        scope: "personal",
        secretId: (
          await makeSecret({ secret: { raw_access_token: "own-key" } })
        ).id,
      });
      expect(await ask(email)).toEqual({ version: 1, answer: {} });
      expect(keysOf(1)).toEqual(expect.arrayContaining([OWN, SHARED]));
    });

    test("does not run for them while no shared key is chosen", async ({
      makeInternalMcpCatalog,
    }) => {
      const install = await installAcme(
        (await makeInternalMcpCatalog({ organizationId })).id,
        undefined,
        true,
      );
      const run = stubSandbox(answered);
      const response = await consult({
        installId: install.id,
        externalName: "acme.own",
        authorization: bridgeBearer(),
        principal: (await UserModel.getById(userId))?.email,
      });
      expect(response.json()).toEqual({
        version: 1,
        refusal: { principal: { credential_missing: OWN } },
      });
      expect(run).not.toHaveBeenCalled();
    });

    test("does not run for them on a shared key without a value", async ({
      makeInternalMcpCatalog,
    }) => {
      await shareKey("acme-shared", "shared-key");
      const install = await installAcme(
        (await makeInternalMcpCatalog({ organizationId })).id,
        { [URL_VARIABLE]: "acme-url", [SHARED]: "acme-shared" },
        true,
      );
      const run = stubSandbox(answered);
      const principal = (await UserModel.getById(userId))?.email;
      const ask = () =>
        consult({
          installId: install.id,
          externalName: "acme.own",
          authorization: bridgeBearer(),
          principal,
        });

      const store = vi
        .spyOn(RuntimeCredentialDefinitionModel, "find")
        .mockRejectedValue(new Error("secret store unavailable"));
      // The runtime asks again after a 502.
      expect((await ask()).statusCode).toBe(502);
      store.mockRestore();

      await RuntimeCredentialConnectionModel.delete({
        organizationId,
        scope: "organization",
        credentialId: "acme-shared",
      });
      expect((await ask()).json()).toEqual({
        version: 1,
        refusal: { principal: { credential_missing: OWN } },
      });
      expect(run).not.toHaveBeenCalled();
    });

    test("gives each script what its own binding asks for", async ({
      makeInternalMcpCatalog,
    }) => {
      const install = await installAcme(
        (await makeInternalMcpCatalog({ organizationId })).id,
      );
      const run = stubSandbox(answered);
      const principal = "person@example.com";
      for (const externalName of ["acme.address", "acme.everyone"])
        expect(
          (
            await consult({
              installId: install.id,
              externalName,
              authorization: bridgeBearer(),
              principal,
            })
          ).statusCode,
        ).toBe(200);
      const [address, everyone] = run.mock.calls.map(([params]) => params);
      expect(address?.command).toContain(principal);
      expect(address?.secretEnv).toEqual([]);
      expect(everyone?.command).not.toContain(principal);
      expect(everyone?.secretEnv).toEqual([
        { name: URL_VARIABLE, value: "https://acme.example" },
      ]);
    });

    describe("on several servers", () => {
      const question = { version: 1, kind: "audience", artifact: {} };
      const call = (prefix: string) => ({
        ...envelope,
        artifact: { args: { name: `mcp/${prefix}/own`, arguments: {} } },
      });

      /** The battery on two servers, each connected by the same person with another key. */
      const installOnTwo = async (
        make: {
          makeInternalMcpCatalog: (params: {
            organizationId: string;
          }) => Promise<{ id: string }>;
          makeTool: (params: {
            catalogId: string;
            name: string;
            rawName: string;
          }) => Promise<unknown>;
          makeSecret: (params: {
            secret: { access_token: string };
          }) => Promise<{ id: string }>;
          makeMcpServer: (params: {
            catalogId: string;
            ownerId: string;
            scope: "personal";
            secretId: string;
          }) => Promise<unknown>;
        },
        shared: boolean,
      ) => {
        if (shared) await shareKey("acme-shared", "shared-key");
        const catalogs: string[] = [];
        for (const prefix of ["docs", "sheets"]) {
          const { id } = await make.makeInternalMcpCatalog({ organizationId });
          await make.makeTool({
            catalogId: id,
            name: `${prefix}__own`,
            rawName: "own",
          });
          await make.makeMcpServer({
            catalogId: id,
            ownerId: userId,
            scope: "personal",
            secretId: (
              await make.makeSecret({
                secret: { access_token: `key-for-${prefix}` },
              })
            ).id,
          });
          catalogs.push(id);
        }
        const install = await installAcme(
          catalogs[0],
          {
            [URL_VARIABLE]: "acme-url",
            ...(shared && { [SHARED]: "acme-shared" }),
          },
          true,
        );
        await attach({
          organizationId,
          batteryName: "acme",
          catalogId: catalogs[1],
          packageHash: install.packageHash,
          credentialBindings: install.credentialBindings,
        });
        const run = stubSandbox(answered);
        const principal = (await UserModel.getById(userId))?.email;
        return async (payload: unknown) => {
          run.mockClear();
          const { statusCode } = await consult({
            installId: install.id,
            externalName: "acme.own",
            authorization: bridgeBearer(),
            principal,
            payload,
          });
          const env = run.mock.calls[0]?.[0]?.secretEnv;
          return {
            statusCode,
            own: env?.find(({ name }) => name === OWN)?.value,
            shared: env?.find(({ name }) => name === SHARED)?.value,
          };
        };
      };

      test("a check uses the connection to the server whose tool is called", async ({
        makeInternalMcpCatalog,
        makeTool,
        makeSecret,
        makeMcpServer,
      }) => {
        const ask = await installOnTwo(
          { makeInternalMcpCatalog, makeTool, makeSecret, makeMcpServer },
          true,
        );
        for (const prefix of ["docs", "sheets"])
          expect(await ask(call(prefix))).toMatchObject({
            statusCode: 200,
            own: `key-for-${prefix}`,
          });
        // No server of the battery carries this tool.
        expect(await ask(call("other"))).toMatchObject({ statusCode: 409 });
      });

      test("a check of a result uses the connection to the server whose tool returned it", async ({
        makeInternalMcpCatalog,
        makeTool,
        makeSecret,
        makeMcpServer,
      }) => {
        const ask = await installOnTwo(
          { makeInternalMcpCatalog, makeTool, makeSecret, makeMcpServer },
          true,
        );
        // A sanitizer is sent the name of the tool beside the result.
        const result = (prefix: string) => ({
          version: 1,
          kind: "sanitizer",
          artifact: { tool: `mcp/${prefix}/own`, arguments: {}, body: "" },
        });
        for (const prefix of ["docs", "sheets"])
          expect(await ask(result(prefix))).toMatchObject({
            statusCode: 200,
            own: `key-for-${prefix}`,
          });
        // A sanitizer of something else names no tool. A sanitizer and an
        // authority are also asked about the tools of other servers. No
        // connection is the person's own for those, so the shared key answers.
        const unnamed = {
          version: 1,
          kind: "sanitizer",
          artifact: { body: "" },
        };
        const judged = {
          version: 1,
          kind: "authority",
          artifact: { tool: "mcp/other/own", arguments: {}, requirements: [] },
        };
        for (const about of [unnamed, result("other"), judged])
          expect(await ask(about)).toMatchObject({
            statusCode: 200,
            own: undefined,
            shared: "shared-key",
          });
      });

      test("a question about no call is for the shared key alone", async ({
        makeInternalMcpCatalog,
        makeTool,
        makeSecret,
        makeMcpServer,
      }) => {
        const ask = await installOnTwo(
          { makeInternalMcpCatalog, makeTool, makeSecret, makeMcpServer },
          true,
        );
        expect(await ask(question)).toEqual({
          statusCode: 200,
          own: undefined,
          shared: "shared-key",
        });
      });

      test("nobody answers a question about no call without the shared key", async ({
        makeInternalMcpCatalog,
        makeTool,
        makeSecret,
        makeMcpServer,
      }) => {
        const ask = await installOnTwo(
          { makeInternalMcpCatalog, makeTool, makeSecret, makeMcpServer },
          false,
        );
        expect(await ask(question)).toMatchObject({ statusCode: 409 });
        expect(await ask(call("docs"))).toMatchObject({ statusCode: 200 });
      });
    });

    test("renews the person's expired grant, and never runs on one it cannot renew", async ({
      makeInternalMcpCatalog,
      makeSecret,
      makeMcpServer,
    }) => {
      const catalogId = (await makeInternalMcpCatalog({ organizationId })).id;
      const install = await installAcme(catalogId, undefined, true);
      const secret = await makeSecret({
        secret: { access_token: "old", refresh_token: "r", expires_at: 1 },
      });
      await makeMcpServer({
        catalogId,
        ownerId: userId,
        scope: "personal",
        secretId: secret.id,
      });
      const run = stubSandbox(answered);
      const principal = (await UserModel.getById(userId))?.email;
      const params = {
        installId: install.id,
        externalName: "acme.own",
        request: JSON.stringify({ ...envelope, annotator: "acme.own" }),
        principal,
      };
      expect(
        await openappaHelperBridge.consult({
          ...params,
          refreshGrant: async () => ({
            ok: false,
            kind: "transient",
            reason: "timeout",
          }),
        }),
      ).toMatchObject({ kind: "failed", cause: "credential_unresolvable" });
      expect(run).not.toHaveBeenCalled();
      await openappaHelperBridge.consult({
        ...params,
        refreshGrant: async () => {
          // Longer than the wait that a shared key would end.
          await new Promise((resolve) => setTimeout(resolve, 3200));
          await SecretModel.update(secret.id, {
            secret: {
              access_token: "renewed",
              refresh_token: "r",
              expires_at: Date.now() + 3_600_000,
            },
          });
          return { ok: true };
        },
      });
      expect(run.mock.calls[0]?.[0]?.secretEnv).toContainEqual({
        name: OWN,
        value: "renewed",
      });
    });

    test("sends the person to connect again once the provider has ended their grant", async ({
      makeInternalMcpCatalog,
      makeSecret,
      makeMcpServer,
    }) => {
      const catalogId = (await makeInternalMcpCatalog({ organizationId })).id;
      const install = await installAcme(catalogId, undefined, true);
      const connection = await makeMcpServer({
        catalogId,
        ownerId: userId,
        scope: "personal",
        secretId: (
          await makeSecret({
            secret: { access_token: "old", refresh_token: "r", expires_at: 1 },
          })
        ).id,
      });
      const run = stubSandbox(answered);
      const refreshGrant = vi.fn(async () => ({
        ok: false as const,
        kind: "terminal" as const,
        category: "refresh_failed" as const,
        message: "The provider refused the grant",
      }));
      const ask = async () =>
        openappaHelperBridge.consult({
          installId: install.id,
          externalName: "acme.own",
          request: JSON.stringify({ ...envelope, annotator: "acme.own" }),
          principal: (await UserModel.getById(userId))?.email,
          refreshGrant,
        });
      const connect = {
        kind: "answered",
        answer: {
          version: 1,
          refusal: { principal: { credential_missing: OWN } },
        },
      };
      expect(await ask()).toMatchObject(connect);
      // The registry now offers them to connect again, and the ended grant is
      // not sent to the provider a second time.
      expect(await McpServerModel.findById(connection.id)).toMatchObject({
        oauthRefreshError: "refresh_failed",
      });
      expect(await ask()).toMatchObject(connect);
      expect(refreshGrant).toHaveBeenCalledTimes(1);
      expect(run).not.toHaveBeenCalled();
    });

    test("runs on the shared key alone while the person's own key cannot be used", async ({
      makeInternalMcpCatalog,
      makeSecret,
      makeMcpServer,
    }) => {
      const catalogId = (await makeInternalMcpCatalog({ organizationId })).id;
      await shareKey("acme-shared", "shared-key");
      const install = await installAcme(
        catalogId,
        { [URL_VARIABLE]: "acme-url", [SHARED]: "acme-shared" },
        true,
      );
      const connect = async () =>
        makeMcpServer({
          catalogId,
          ownerId: userId,
          scope: "personal",
          secretId: (
            await makeSecret({
              secret: {
                access_token: "old",
                refresh_token: "r",
                expires_at: 1,
              },
            })
          ).id,
        });
      const connection = await connect();
      const run = stubSandbox(answered);
      const principal = (await UserModel.getById(userId))?.email;
      const expectSharedKeyAlone = async (refreshGrant: RefreshGrant) => {
        run.mockClear();
        expect(
          await openappaHelperBridge.consult({
            installId: install.id,
            externalName: "acme.own",
            request: JSON.stringify({ ...envelope, annotator: "acme.own" }),
            principal,
            refreshGrant,
          }),
        ).toMatchObject({ kind: "answered", answer: { answer: {} } });
        expect(run).toHaveBeenCalledTimes(1);
        const env = run.mock.calls[0]?.[0]?.secretEnv;
        expect(env).toContainEqual({ name: SHARED, value: "shared-key" });
        expect(env?.map(({ name }) => name)).not.toContain(OWN);
      };

      // The provider does not answer.
      await expectSharedKeyAlone(async () => ({
        ok: false,
        kind: "transient",
        reason: "timeout",
      }));
      // It accepts the renewal, and never answers it.
      await expectSharedKeyAlone(() => new Promise(() => {}));
      // The provider has ended the grant, and the registry still says so.
      await expectSharedKeyAlone(async () => ({
        ok: false,
        kind: "terminal",
        category: "refresh_failed",
        message: "The provider refused the grant",
      }));
      expect(await McpServerModel.findById(connection.id)).toMatchObject({
        oauthRefreshError: "refresh_failed",
      });
      // Nothing says which of two connections is theirs.
      await connect();
      await expectSharedKeyAlone(async () => ({ ok: true }));
    });

    test("says what is wrong with the person's own connection when the shared key alone is not enough", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
    }) => {
      const catalogId = (await makeInternalMcpCatalog({ organizationId })).id;
      await shareKey("acme-shared", "shared-key");
      const install = await installAcme(
        catalogId,
        { [URL_VARIABLE]: "acme-url", [SHARED]: "acme-shared" },
        true,
      );
      const run = stubSandbox({ exitCode: 1, stdout: "", stderr: "no key" });
      const principal = (await UserModel.getById(userId))?.email;
      const ask = () =>
        openappaHelperBridge.consult({
          installId: install.id,
          externalName: "acme.own",
          request: JSON.stringify({ ...envelope, annotator: "acme.own" }),
          principal,
        });
      const connect = {
        kind: "answered",
        answer: {
          version: 1,
          refusal: { principal: { credential_missing: OWN } },
        },
        diagnostics: "no key",
      };

      // They have no connection to repair, so the helper's failure stands.
      expect(await ask()).toMatchObject({
        kind: "failed",
        cause: "helper_exited",
        diagnostics: "no key",
      });
      // Theirs no longer signs in.
      const connection = await makeMcpServer({
        catalogId,
        ownerId: userId,
        scope: "personal",
      });
      await McpServerModel.recordOAuthRefreshFailure(connection.id, {
        oauthRefreshError: "refresh_failed",
        oauthRefreshErrorMessage: "The provider refused the grant",
        oauthRefreshErrorDescription: null,
        oauthRefreshFailedAt: new Date(),
      });
      expect(await ask()).toMatchObject(connect);
      expect(run).toHaveBeenCalledTimes(2);
      // They have two, and connecting again would not help.
      await makeMcpServer({ catalogId, ownerId: userId, scope: "personal" });
      expect(await ask()).toMatchObject({
        kind: "failed",
        cause: "credential",
        reason: "the person has more than one connection to this server",
        diagnostics: "no key",
      });
    });

    test("runs without the optional shared key once its value is gone", async ({
      makeInternalMcpCatalog,
      makeSecret,
      makeMcpServer,
    }) => {
      const catalogId = (await makeInternalMcpCatalog({ organizationId })).id;
      await shareKey("acme-shared", "shared-key");
      const install = await installAcme(catalogId, {
        [URL_VARIABLE]: "acme-url",
        [SHARED]: "acme-shared",
      });
      await makeMcpServer({
        catalogId,
        ownerId: userId,
        scope: "personal",
        secretId: (await makeSecret({ secret: { access_token: "own" } })).id,
      });
      const run = stubSandbox(answered);
      const ask = async () =>
        (
          await consult({
            installId: install.id,
            externalName: "acme.own",
            authorization: bridgeBearer(),
            principal: (await UserModel.getById(userId))?.email,
          })
        ).statusCode;
      const drop = (credentialId: string) =>
        RuntimeCredentialConnectionModel.delete({
          organizationId,
          scope: "organization",
          credentialId,
        });
      await drop("acme-shared");
      expect(await ask()).toBe(200);
      expect(run.mock.calls[0]?.[0]?.secretEnv).toEqual(
        expect.arrayContaining([
          { name: OWN, value: "own" },
          { name: URL_VARIABLE, value: "https://acme.example" },
        ]),
      );
      expect(run.mock.calls[0]?.[0]?.secretEnv).toHaveLength(2);
      // One it needs still stops it.
      await drop("acme-url");
      expect(await ask()).not.toBe(200);
      expect(run).toHaveBeenCalledTimes(1);
    });

    test("can be attached to several servers", async ({
      makeInternalMcpCatalog,
      makeTool,
    }) => {
      const packageHash = await uploadAcme(false);
      const attachTo = async (name: string) => {
        const catalogId = (
          await makeInternalMcpCatalog({ organizationId, name })
        ).id;
        await makeTool({ catalogId, name: `${name}__own`, rawName: "own" });
        return openappaBatteriesService.createInstall({
          userId,
          organizationId,
          install: { batteryName: "acme", catalogId, packageHash },
        });
      };
      await attachTo("acme_one");
      await attachTo("acme_two");
      const installs = await OpenAppaBatteryInstallModel.list(organizationId);
      expect(
        installs.filter(({ batteryName }) => batteryName === "acme"),
      ).toHaveLength(2);
    });

    describe("says which shared key it lacks on several servers", () => {
      /** Attaches the battery to one more server and reads what it lacks. */
      const attaching = async (
        make: {
          makeInternalMcpCatalog: (params: {
            organizationId: string;
            name: string;
          }) => Promise<{ id: string }>;
          makeTool: (params: {
            catalogId: string;
            name: string;
            rawName: string;
          }) => Promise<unknown>;
        },
        battery: {
          sharedServesAll: boolean;
          namesNoTool: "nothing" | "audience" | "check";
          cleansResults?: boolean;
        },
      ) => {
        // Its scripts run in the sandbox, so only a deployment with one takes
        // the target that reads each person's key.
        vi.spyOn(sandboxRuntimeService, "isEnabled", "get").mockReturnValue(
          true,
        );
        await shareKey("acme-url", "https://acme.example");
        await openappaBatteriesService.setCredentialBinding({
          userId,
          organizationId,
          variable: URL_VARIABLE,
          key: "acme-url",
        });
        const packageHash = await uploadAcme(
          battery.sharedServesAll,
          battery.namesNoTool,
          battery.cleansResults,
        );
        const lacks = async () =>
          (
            await openappaBatteriesService.policyDeclarations(organizationId)
          ).batteries.find(({ name }) => name === "acme")?.missingSharedKey;
        return {
          lacks,
          attachTo: async (name: string) => {
            const catalogId = (
              await make.makeInternalMcpCatalog({ organizationId, name })
            ).id;
            await make.makeTool({
              catalogId,
              name: `${name}__own`,
              rawName: "own",
            });
            await openappaBatteriesService.createInstall({
              userId,
              organizationId,
              install: { batteryName: "acme", catalogId, packageHash },
            });
            return lacks();
          },
        };
      };

      test("the key that stands in for each person's own, until it has a value", async ({
        makeInternalMcpCatalog,
        makeTool,
      }) => {
        const { attachTo, lacks } = await attaching(
          { makeInternalMcpCatalog, makeTool },
          { sharedServesAll: true, namesNoTool: "audience" },
        );
        // One server: every check reads the person's connection to it.
        expect(await attachTo("acme_one")).toBeNull();
        expect(await attachTo("acme_two")).toEqual({
          variable: SHARED,
          key: null,
        });
        await shareKey("acme-shared", "shared-key");
        await openappaBatteriesService.setCredentialBinding({
          userId,
          organizationId,
          variable: SHARED,
          key: "acme-shared",
        });
        expect(await lacks()).toBeNull();
        // A bound key whose value is gone answers nothing either.
        await RuntimeCredentialConnectionModel.delete({
          organizationId,
          scope: "organization",
          credentialId: "acme-shared",
        });
        expect(await lacks()).toEqual({
          variable: SHARED,
          key: "acme-shared",
        });
      });

      test("none to bind, where the battery names no shared key", async ({
        makeInternalMcpCatalog,
        makeTool,
      }) => {
        const { attachTo } = await attaching(
          { makeInternalMcpCatalog, makeTool },
          { sharedServesAll: false, namesNoTool: "audience" },
        );
        expect(await attachTo("acme_one")).toBeNull();
        expect(await attachTo("acme_two")).toEqual({
          variable: null,
          key: null,
        });
      });

      test("nothing, where only checks of tool calls read each person's key", async ({
        makeInternalMcpCatalog,
        makeTool,
      }) => {
        // A check of a call reads the connection to the server that has the
        // tool, with or without a shared key.
        const { attachTo } = await attaching(
          { makeInternalMcpCatalog, makeTool },
          { sharedServesAll: false, namesNoTool: "nothing" },
        );
        expect(await attachTo("acme_one")).toBeNull();
        expect(await attachTo("acme_two")).toBeNull();
      });

      test("nothing, where a sanitizer of a result reads each person's key", async ({
        makeInternalMcpCatalog,
        makeTool,
      }) => {
        // A sanitizer of a result is sent the name of the tool that returned
        // it, which says whose connection to read.
        const { attachTo } = await attaching(
          { makeInternalMcpCatalog, makeTool },
          {
            sharedServesAll: false,
            namesNoTool: "nothing",
            cleansResults: true,
          },
        );
        expect(await attachTo("acme_one")).toBeNull();
        expect(await attachTo("acme_two")).toBeNull();
      });

      test("the key for a check that is not sent the name of the tool", async ({
        makeInternalMcpCatalog,
        makeTool,
      }) => {
        // Sent one argument of the call, the check does not say which
        // server's tool was called.
        const { attachTo } = await attaching(
          { makeInternalMcpCatalog, makeTool },
          { sharedServesAll: true, namesNoTool: "check" },
        );
        expect(await attachTo("acme_one")).toBeNull();
        expect(await attachTo("acme_two")).toEqual({
          variable: SHARED,
          key: null,
        });
      });
    });

    describe("never takes for a person's own key", () => {
      const field = (promptOnInstallation?: boolean) => ({
        type: "string" as const,
        title: "Key",
        description: "",
        required: true,
        sensitive: true,
        promptOnInstallation,
      });
      test.for<{
        what: string;
        catalog: Pick<InsertInternalMcpCatalog, "userConfig" | "oauthConfig">;
        secret: Record<string, string>;
        key: string | null;
      }>([
        {
          what: "a token the server fills in for everyone",
          catalog: { userConfig: { access_token: field(false) } },
          secret: { access_token: "everyone" },
          key: null,
        },
        {
          what: "a filled-in secret beside the one they typed",
          catalog: { userConfig: { site: field(false), key: field() } },
          secret: { site: "everyone", key: "typed" },
          key: "typed",
        },
        {
          what: "one of two secrets they typed",
          catalog: { userConfig: { id: field(), key: field() } },
          secret: { id: "typed-id", key: "typed" },
          key: null,
        },
        {
          what: "the token of a server that signs in as an application",
          catalog: {
            oauthConfig: {
              name: "Acme",
              server_url: "https://acme.example",
              grant_type: "client_credentials" as const,
              client_id: "app",
              redirect_uris: [],
              scopes: [],
              default_scopes: [],
              supports_resource_metadata: false,
            },
          },
          secret: { access_token: "application" },
          key: null,
        },
      ])(
        "$what",
        async (
          { catalog, secret, key },
          { makeInternalMcpCatalog, makeSecret, makeMcpServer },
        ) => {
          const catalogId = (
            await makeInternalMcpCatalog({ organizationId, ...catalog })
          ).id;
          const install = await installAcme(catalogId);
          await makeMcpServer({
            catalogId,
            ownerId: userId,
            scope: "personal",
            secretId: (await makeSecret({ secret })).id,
          });
          const run = stubSandbox(answered);
          const { statusCode } = await consult({
            installId: install.id,
            externalName: "acme.own",
            authorization: bridgeBearer(),
            principal: (await UserModel.getById(userId))?.email,
          });
          if (key === null) {
            // Connecting again would not help, so it is not what they are told.
            expect(statusCode).toBe(409);
            expect(run).not.toHaveBeenCalled();
          } else {
            expect(statusCode).toBe(200);
            expect(run.mock.calls[0]?.[0]?.secretEnv).toContainEqual({
              name: OWN,
              value: key,
            });
          }
        },
      );
    });
  });

  test("the archestra audience is answered from the organization's own membership, never a sandbox", async ({
    makeUser,
    makeMember,
    makeTeam,
    makeTeamMember,
  }) => {
    await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
    const install = await attach({
      organizationId,
      batteryName: "archestra",
      catalogId: ARCHESTRA_MCP_CATALOG_ID,
      credentialBindings: {},
    });
    const run = vi.spyOn(sandboxRuntimeService, "runCommand");
    const member = async (email: string) => {
      const user = await makeUser({ email });
      await makeMember(user.id, organizationId);
      return user;
    };
    const alice = await member("alice@example.com");
    const bob = await member("bob@example.com");
    const admin = await UserModel.getEmailById(userId);
    const parent = await makeTeam(organizationId, userId, { name: "eng" });
    const child = await makeTeam(organizationId, userId, {
      name: "platform/api",
      parentId: parent.id,
    });
    await makeTeamMember(parent.id, alice.id);
    await makeTeamMember(child.id, bob.id);
    await makeTeam(organizationId, userId, { name: "twin" });
    await makeTeam(organizationId, userId, { name: "twin" });
    const outsider = await makeUser({ email: "carol@example.com" });
    // A team row outliving its user's membership reaches no audience. The
    // fixture would make the user a member, so the row is written directly.
    await TeamModel.addMember(parent.id, outsider.id, "member", false);

    const ask = async (artifact: Record<string, string>) => {
      const response = await consult({
        installId: install.id,
        externalName: "archestra",
        authorization: bridgeBearer(),
        payload: {
          version: 1,
          kind: "audience",
          name: "archestra",
          declaration: { templates: ["members", "team/<team>", "user/<user>"] },
          artifact,
        },
      });
      return response.statusCode === 200
        ? response.json().answer
        : response.statusCode;
    };
    const members = async (selector: string) => {
      const answer = await ask({ selector });
      return typeof answer === "number" ? answer : answer.members.sort();
    };

    const pool = config.daggerRuntime.maxConcurrent;
    config.daggerRuntime.maxConcurrent = 1;
    try {
      expect(
        await Promise.all([members("members"), members("members")]),
      ).toEqual([
        [admin, "alice@example.com", "bob@example.com"].sort(),
        [admin, "alice@example.com", "bob@example.com"].sort(),
      ]);
    } finally {
      config.daggerRuntime.maxConcurrent = pool;
    }

    expect(await members("members")).toEqual(
      [admin, "alice@example.com", "bob@example.com"].sort(),
    );
    // A child team's members reach what is shared with its ancestors.
    expect(await members("team/eng")).toEqual([
      "alice@example.com",
      "bob@example.com",
    ]);
    expect(await members(`team/${child.id}`)).toEqual(["bob@example.com"]);
    expect(await members("team/platform/api")).toEqual(["bob@example.com"]);
    expect(await members(`user/${bob.id}`)).toEqual(["bob@example.com"]);
    expect(await members("user/alice@example.com")).toEqual([
      "alice@example.com",
    ]);
    expect(await ask({ member: `archestra:${alice.id}` })).toEqual({
      principal: "alice@example.com",
    });
    expect(await ask({ member: `archestra:${outsider.id}` })).toEqual({
      principal: null,
    });
    // What the source cannot name exactly answers nothing, never an empty set.
    for (const unanswerable of [
      "team/twin",
      "team/nobody",
      `user/${outsider.id}`,
      "teams/eng",
    ])
      expect(await members(unanswerable), unanswerable).toBe(409);
    expect(run).not.toHaveBeenCalled();
  });

  test("consults that never reach the sandbox do not consume sandbox capacity", async ({
    makeInternalMcpCatalog,
  }) => {
    const unbound = await installGithub(
      (await makeInternalMcpCatalog({ organizationId })).id,
    );
    const params = {
      installId: unbound.id,
      externalName: "github.repository-visibility",
      request: JSON.stringify(envelope),
    };
    const pool = config.daggerRuntime.maxConcurrent;
    config.daggerRuntime.maxConcurrent = 1;
    let outcomes: string[];
    try {
      outcomes = (
        await Promise.all([
          openappaHelperBridge.consult(params),
          openappaHelperBridge.consult(params),
        ])
      ).map((outcome) => outcome.kind);
    } finally {
      config.daggerRuntime.maxConcurrent = pool;
    }
    expect(outcomes.sort()).toEqual(["failed", "failed"]);
    // A later validation failure is still reported as its actual cause.
    expect((await openappaHelperBridge.consult(params)).kind).toBe("failed");
  });

  test("sandbox executions retain their concurrency cap, hand a freed slot to a waiting consult, and release capacity on completion", async ({
    makeInternalMcpCatalog,
  }) => {
    const install = await installBoundGithub(makeInternalMcpCatalog);
    const result = {
      exitCode: 0,
      stdout: '{"version":1,"answer":{"ok":true}}',
      stderr: "",
      durationMs: 1,
      timedOut: false,
      truncated: false,
    };
    let release!: (value: typeof result) => void;
    const pending = new Promise<typeof result>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const run = stubSandbox(result);
    run.mockImplementationOnce(() => {
      started();
      return pending;
    });
    const params = {
      installId: install.id,
      externalName: "github.repository-visibility",
      request: JSON.stringify(envelope),
    };
    const pool = config.daggerRuntime.maxConcurrent;
    config.daggerRuntime.maxConcurrent = 1;
    const first = openappaHelperBridge.consult(params);
    let waiting: ReturnType<typeof openappaHelperBridge.consult> | undefined;
    try {
      await entered;
      // No slot frees up while it may wait: the consult is turned away.
      expect((await openappaHelperBridge.consult(params)).kind).toBe("busy");
      // A slot that frees up while a consult waits is handed to it.
      waiting = openappaHelperBridge.consult(params);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(run).toHaveBeenCalledTimes(1);
      release(result);
      await first;
      expect((await waiting)?.kind).toBe("answered");
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      release(result);
      await first;
      await waiting;
      config.daggerRuntime.maxConcurrent = pool;
    }
    expect((await openappaHelperBridge.consult(params)).kind).toBe("answered");
    expect(run).toHaveBeenCalledTimes(3);
  });

  test.skipIf(!config.daggerRuntime.enabled)(
    "a bound helper runs in the sandbox with the envelope on stdin, and the credential and its budget in its environment",
    async ({ makeInternalMcpCatalog }) => {
      const files = [
        {
          path: "appa-package.toml",
          text: 'schema = 1\nname = "acme"\ndescription = "Echo helper"\n[battery]\npolicy = "appa.toml"\nhosts = []\nnamespaces = ["acme"]\nhelpers = ["echo.py"]\n',
        },
        {
          path: "appa.toml",
          text: '[policy]\nversion = 2\n[[policy.annotator]]\nname = "acme.echo"\nranks = ["suspicious"]\naudiences = ["self"]\nmarks = []\n[externals.annotators."acme.echo"]\ncommand = ["python3", "echo.py"]\ntoken_env = "APPA_PROVIDER_ACME_TOKEN"\n[[policy.tool]]\nname = "mcp/acme/list"\ndelta = {}\n',
        },
        {
          path: "echo.py",
          text: 'import hashlib, json, os, sys\nrequest = json.load(sys.stdin)\ntoken = os.environ["APPA_PROVIDER_ACME_TOKEN"]\nprint(json.dumps({"version": 1, "answer": {"echo": request["arguments"], "token_sha256": hashlib.sha256(token.encode()).hexdigest(), "budget_ms": os.environ.get("APPA_CONSULT_TIMEOUT_MS")}}))\n',
        },
      ];
      await openappaBatteriesService.uploadPackage({
        userId,
        organizationId,
        name: "acme",
        files,
      });
      await RuntimeCredentialDefinitionModel.create({
        organizationId,
        createdBy: userId,
        definition: {
          key: "acme-token",
          name: "Acme token",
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
        credentialId: "acme-token",
        value: "acme-secret-value",
      });
      const install = await attach({
        organizationId,
        batteryName: "acme",
        catalogId: (await makeInternalMcpCatalog({ organizationId })).id,
        credentialBindings: { APPA_PROVIDER_ACME_TOKEN: "acme-token" },
      });
      // Warm the engine session first: the bridge budget covers one consult,
      // not the CLI download and image pull of a cold session.
      await sandboxRuntimeService.attach("consult.openappa-helpers.test");
      const timed = async () => {
        const startedAt = Date.now();
        const response = await consult({
          installId: install.id,
          externalName: "acme.echo",
          authorization: bridgeBearer(),
        });
        return { response, ms: Date.now() - startedAt };
      };
      const first = await timed();
      const second = await timed();
      console.info(
        `[helper wall-clock] first=${first.ms}ms second=${second.ms}ms`,
      );
      const response = second.response;
      expect(first.response.statusCode).toBe(200);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        version: 1,
        answer: {
          echo: envelope.arguments,
          token_sha256: createHash("sha256")
            .update("acme-secret-value")
            .digest("hex"),
          budget_ms: "10000",
        },
      });
    },
    // A cold engine session downloads the CLI and pulls the base image.
    180_000,
  );
});

/**
 * A derived install row the test relies on. Rows are only ever written as a
 * whole organization, so an attach carries the rows already there.
 */
async function attach(params: {
  organizationId: string;
  batteryName: string;
  catalogId: string;
  credentialBindings: Record<string, string>;
  packageHash?: string | null;
}) {
  const { organizationId, packageHash = null, ...row } = params;
  const existing = await OpenAppaBatteryInstallModel.list(organizationId);
  const rows = await OpenAppaBatteryInstallModel.replaceAll({
    organizationId,
    rows: [
      ...existing.map((install) => ({
        batteryName: install.batteryName,
        catalogId: install.catalogId,
        status: install.status,
        target: install.target,
        packageHash: install.packageHash,
        lastError: install.lastError,
        credentialBindings: install.credentialBindings,
      })),
      {
        ...row,
        status: "active" as const,
        target: "multi-user" as const,
        packageHash,
        lastError: null,
      },
    ],
  });
  const install = rows.at(-1);
  if (!install) throw new Error("the battery install was not written");
  return install;
}
