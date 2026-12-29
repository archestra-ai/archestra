import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { vi } from "vitest";
import config from "@/config";
import db, { schema } from "@/database";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { agentSandboxApi } from "@/k8s/agent-runtime/sandbox-api";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import { RuntimeCredentialConnectionModel } from "@/models";
import { makeKeyWithModel } from "@/routes/agent-runtime/agent-runtime-account.test-helpers";
import {
  preflightAgentRuntimeCredentials,
  resolveAgentRuntimeCredentials,
} from "@/services/agent-runtime/credentials";
import {
  createRuntimeCredentialDefinition,
  setRuntimeCredentialConnection,
  updateRuntimeCredentialDefinition,
} from "@/services/agent-runtime/runtime-credentials";
import { resolveCredential } from "@/services/credentials";
import { afterEach, beforeEach, expect, test } from "@/test";
import { useMswServer as setupMswServer } from "@/test/msw";
import {
  declareGithub,
  storedHostMembers,
} from "@/test/openappa-github-roster";
import type { User } from "@/types";

const server = setupMswServer();
let app: FastifyInstanceWithZod;
let user: User;
let organizationId: string;
let clock = 0;
let exchanges: Record<string, string>[];

beforeEach(async ({ makeAdmin, makeOrganization, makeMember }) => {
  user = await makeAdmin();
  organizationId = (await makeOrganization()).id;
  await makeMember(user.id, organizationId, { role: "admin" });
  await createRuntimeCredentialDefinition({
    organizationId,
    userId: user.id,
    definition: {
      description: "",
      icon: null,
      key: "repository-app",
      name: "Repository App",
      kind: "github_app",
      allowPersonal: false,
      allowOrganization: true,
      githubUrl: "https://api.github.com",
      appId: "123",
      installationId: "456",
      githubClientId: "test-client",
    },
  });
  await setRuntimeCredentialConnection({
    organizationId,
    userId: user.id,
    credentialId: "repository-app",
    scope: "organization",
    value: JSON.stringify({
      privateKey: "test-private-key",
      clientSecret: "test-client-secret",
    }),
  });
  await createRuntimeCredentialDefinition({
    organizationId,
    userId: user.id,
    definition: {
      description: "",
      icon: null,
      key: "github-user",
      name: "GitHub",
      kind: "github_app_user",
      allowPersonal: true,
      allowOrganization: false,
      githubAppCredentialKey: "repository-app",
    },
  });
  app = createFastifyInstance();
  app.addHook("onRequest", async (request) => {
    request.user = user;
    request.organizationId = organizationId;
  });
  registerAuditLogHook(app);
  await app.register((await import("./runtime-credential.routes")).default);
  exchanges = [];
  clock = 0;
  server.use(
    http.post(
      "https://github.com/login/oauth/access_token",
      async ({ request }) => {
        exchanges.push((await request.json()) as Record<string, string>);
        return HttpResponse.json({
          access_token: `access-${++clock}`,
          refresh_token: `refresh-${clock}`,
          expires_in: 28800,
          refresh_token_expires_in: 15897600,
        });
      },
    ),
    http.get("https://api.github.com/user", ({ request }) => {
      expect(request.headers.get("authorization")).toBe("Bearer access-1");
      return HttpResponse.json({ id: 12345, login: "example-developer" });
    }),
  );
});
afterEach(async () => {
  await app.close();
});

test("connects the verified account once, binds PKCE, and resolves only its access token for every consumer", async () => {
  const url = await start();
  expect(url.origin).toBe("https://github.com");
  expect(url.searchParams.get("client_id")).toBe("test-client");
  const response = await complete(url);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    id: "github-user",
    login: "example-developer",
    configured: true,
  });
  expect(
    createHash("sha256").update(exchanges[0].code_verifier).digest("base64url"),
  ).toBe(url.searchParams.get("code_challenge"));
  const owner = {
    organizationId,
    userId: user.id,
    credentialId: "github-user",
    scope: "personal" as const,
  };
  const credential = await resolveCredential(owner);
  expect(credential?.value).toBe("access-1");
  expect(credential?.expiresAt).toBeGreaterThan(Date.now());
  expect(
    await resolveCredential({ ...owner, userId: "another-user" }),
  ).toBeNull();
  expect(await resolveCredential({ ...owner, userId: null })).toBeNull();
  const [connection] = await db
    .select({ githubId: schema.runtimeCredentialConnectionsTable.githubId })
    .from(schema.runtimeCredentialConnectionsTable)
    .where(
      and(
        eq(schema.runtimeCredentialConnectionsTable.userId, user.id),
        eq(
          schema.runtimeCredentialConnectionsTable.credentialId,
          "github-user",
        ),
      ),
    );
  expect(connection.githubId).toBe(12345);
  expect((await complete(url)).statusCode).toBe(400);
  expect(exchanges).toHaveLength(1);
  expect(response.body).not.toContain("access-1");
  expect(response.body).not.toContain("refresh-1");
  const [audit] = await db
    .select()
    .from(schema.auditLogsTable)
    .where(
      and(
        eq(schema.auditLogsTable.organizationId, organizationId),
        eq(schema.auditLogsTable.action, "credential.updated"),
      ),
    );
  expect(audit).toBeDefined();
  expect(audit.after).toMatchObject({
    credentialId: "github-user",
    scope: "personal",
  });
  expect(audit.after).not.toEqual(audit.before);
  expect(JSON.stringify(audit)).not.toMatch(
    /access-1|refresh-1|test-client-secret|test-code/,
  );
});

test("rejects state from another user and rejects manual token substitution", async ({
  makeUser,
}) => {
  const url = await start();
  const originalUser = user;
  user = await makeUser();
  expect((await complete(url)).statusCode).toBe(400);
  user = originalUser;
  expect((await complete(url)).statusCode).toBe(200);
  const manual = await app.inject({
    method: "PUT",
    url: "/api/credentials/github-user/personal",
    payload: { value: "forged-token" },
  });
  expect(manual.statusCode).toBe(400);
});

test("starting a new sign-in invalidates the previous authorization state", async () => {
  const previous = await start();
  const current = await start();
  expect((await complete(previous)).statusCode).toBe(400);
  expect(exchanges).toHaveLength(0);
  expect((await complete(current)).statusCode).toBe(200);
  expect(exchanges).toHaveLength(1);
});

test("rotates expiring tokens, preserves account binding, and disconnect cancels pending sign-in", async () => {
  await complete(await start());
  const owner = {
    organizationId,
    userId: user.id,
    credentialId: "github-user",
    scope: "personal" as const,
  };
  const stored = JSON.parse(
    (await RuntimeCredentialConnectionModel.resolveValue(owner)) ?? "null",
  );
  await RuntimeCredentialConnectionModel.upsert({
    ...owner,
    value: JSON.stringify({ ...stored, expiresAt: Date.now() - 1 }),
  });
  expect((await resolveCredential(owner))?.value).toBe("access-2");
  expect(exchanges[1]).toMatchObject({
    refresh_token: "refresh-1",
    grant_type: "refresh_token",
    client_id: "test-client",
  });
  const rotated = JSON.parse(
    (await RuntimeCredentialConnectionModel.resolveValue(owner)) ?? "null",
  );
  expect(rotated).toMatchObject({
    refreshToken: "refresh-2",
    githubId: 12345,
    login: "example-developer",
  });
  const pending = await start();
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: "/api/credentials/github-user/personal",
      })
    ).statusCode,
  ).toBe(200);
  expect((await complete(pending)).statusCode).toBe(400);
  expect(await resolveCredential(owner)).toBeNull();
  const audits = await db
    .select()
    .from(schema.auditLogsTable)
    .where(eq(schema.auditLogsTable.organizationId, organizationId));
  expect(audits).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        action: "credential.updated",
        before: expect.objectContaining({
          credentialId: "github-user",
          scope: "personal",
        }),
        after: null,
      }),
    ]),
  );
  expect(JSON.stringify(audits)).not.toMatch(
    /access-2|refresh-2|test-client-secret/,
  );
});

test("parallel consumers refresh a shared user connection only once", async () => {
  await complete(await start());
  const owner = {
    organizationId,
    userId: user.id,
    credentialId: "github-user",
    scope: "personal" as const,
  };
  const stored = JSON.parse(
    (await RuntimeCredentialConnectionModel.resolveValue(owner)) ?? "null",
  );
  await RuntimeCredentialConnectionModel.upsert({
    ...owner,
    value: JSON.stringify({ ...stored, expiresAt: Date.now() - 1 }),
  });
  const values = await Promise.all([
    resolveCredential(owner),
    resolveCredential(owner),
  ]);
  expect(values.map((entry) => entry?.value)).toEqual(["access-2", "access-2"]);
  expect(exchanges).toHaveLength(2);
});

test("connects an Enterprise Managed Users account, whose login has an underscore", async () => {
  server.use(
    http.get("https://api.github.com/user", () =>
      HttpResponse.json({ id: 12345, login: "mona-cat_octo" }),
    ),
  );
  const response = await complete(await start());
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({ login: "mona-cat_octo" });
  const credential = await resolveCredential({
    organizationId,
    userId: user.id,
    credentialId: "github-user",
    scope: "personal",
  });
  expect(credential?.value).toBe("access-1");
});

test("does not save tokens when GitHub cannot verify the user", async () => {
  server.use(
    http.get("https://api.github.com/user", () =>
      HttpResponse.json({ message: "Unauthorized" }, { status: 401 }),
    ),
  );
  expect((await complete(await start())).statusCode).toBe(502);
  expect(
    await resolveCredential({
      organizationId,
      userId: user.id,
      credentialId: "github-user",
      scope: "personal",
    }),
  ).toBeNull();
});

test("a connected account joins the member roster of GitHub's deployed target", async ({
  makeInternalMcpCatalog,
  makeTool,
}) => {
  const openappa = { ...config.openappa };
  const sandbox = config.codeRuntime.enabled;
  try {
    await declareGithub({
      organizationId,
      userId: user.id,
      makeInternalMcpCatalog,
      makeTool,
    });
    expect(await storedHostMembers(organizationId)).toEqual({});

    expect((await complete(await start())).statusCode).toBe(200);
    expect(await storedHostMembers(organizationId)).toEqual({
      "github:12345": user.email,
    });
  } finally {
    config.openappa = openappa;
    config.codeRuntime.enabled = sandbox;
  }
});

test("a connection made with a replaced GitHub App withholds the stale token without blocking optional runs, while setup preflight still offers to reconnect", async ({
  makeAgent,
}) => {
  await app.register(
    (await import("@/routes/agent-runtime/agent-runtime.routes")).default,
  );
  await complete(await start());
  await updateRuntimeCredentialDefinition({
    organizationId,
    key: "repository-app",
    definition: { githubClientId: "replacement-client" },
  });
  const optionalCredential = {
    key: "GITHUB_TOKEN",
    scope: "per_user" as const,
    credentialId: "github-user",
    label: "GitHub",
    required: false,
  };
  const requiredCredential = {
    ...optionalCredential,
    required: true,
  };
  const optionalRuntime = {
    agentId: randomUUID(),
    secretId: null,
    credentials: [optionalCredential],
  };
  const requiredRuntime = {
    agentId: randomUUID(),
    secretId: null,
    credentials: [requiredCredential],
  };

  // Launch preflight and credential resolution withhold the stale token
  // without blocking an optional declaration, while still blocking a required one.
  const optionalLaunchCheck = await preflightAgentRuntimeCredentials({
    runtime: optionalRuntime,
    organizationId,
    userId: user.id,
  });
  expect(optionalLaunchCheck.configured).toEqual([]);
  expect(optionalLaunchCheck.missing).toEqual([]);

  const optionalSetupCheck = await preflightAgentRuntimeCredentials({
    runtime: optionalRuntime,
    organizationId,
    userId: user.id,
    reportOptionalReconnect: true,
  });
  expect(optionalSetupCheck.configured).toEqual([]);
  expect(optionalSetupCheck.missing).toEqual([
    expect.objectContaining({
      key: "GITHUB_TOKEN",
      label: "GitHub",
      reconnect: true,
    }),
  ]);

  const optionalLaunch = await resolveAgentRuntimeCredentials({
    runtime: optionalRuntime,
    organizationId,
    userId: user.id,
  });
  expect(optionalLaunch.env.GITHUB_TOKEN).toBeUndefined();
  expect(optionalLaunch.missing).toEqual([]);
  // The run starts without it, and its reply asks to connect it again.
  expect(optionalLaunch.unavailable).toEqual([
    { key: "GITHUB_TOKEN", label: "GitHub", reconnect: true },
  ]);

  const requiredLaunchCheck = await preflightAgentRuntimeCredentials({
    runtime: requiredRuntime,
    organizationId,
    userId: user.id,
  });
  expect(requiredLaunchCheck.missing).toEqual([
    expect.objectContaining({
      key: "GITHUB_TOKEN",
      label: "GitHub",
      reconnect: true,
    }),
  ]);
  const requiredLaunch = await resolveAgentRuntimeCredentials({
    runtime: requiredRuntime,
    organizationId,
    userId: user.id,
  });
  expect(requiredLaunch.env.GITHUB_TOKEN).toBeUndefined();
  expect(requiredLaunch.missing).toEqual([
    expect.objectContaining({ key: "GITHUB_TOKEN", reconnect: true }),
  ]);

  // The HTTP preflight endpoint marks an optional stale connection ready: true
  // while still returning reconnect: true so the UI offers Reconnect without disabling Send.
  const sandboxSpy = vi
    .spyOn(agentSandboxApi, "isInstalled", "get")
    .mockReturnValue(true);
  try {
    const baseRuntimeConfig = {
      image: "example.com/coding-agent:latest",
      command: null,
      inferenceProtocol: "openai_responses" as const,
      backend: "kubernetes" as const,
      steerMode: "pipe" as const,
      privileged: false,
      environment: null,
      ttlHours: null,
      idleTimeoutMinutes: null,
    };
    const optionalAgent = await makeAgent({
      organizationId,
      authorId: user.id,
      agentType: "agent",
      runtime: { ...baseRuntimeConfig, credentials: [optionalCredential] },
    });
    const requiredAgent = await makeAgent({
      organizationId,
      authorId: user.id,
      agentType: "agent",
      runtime: { ...baseRuntimeConfig, credentials: [requiredCredential] },
    });
    // A model connection for the runs themselves: only the credential
    // decides whether they are ready.
    await makeKeyWithModel({
      organizationId,
      provider: "openai",
      modelId: "gpt-5.4",
    });
    const optionalHttpPreflight = await app.inject({
      method: "GET",
      url: `/api/agents/${optionalAgent.id}/runtime/preflight`,
    });
    expect(optionalHttpPreflight.statusCode).toBe(200);
    expect(optionalHttpPreflight.json()).toMatchObject({
      ready: true,
      configured: [],
      missing: [
        {
          key: "GITHUB_TOKEN",
          label: "GitHub",
          reconnect: true,
          canConnect: true,
        },
      ],
    });
    const requiredHttpPreflight = await app.inject({
      method: "GET",
      url: `/api/agents/${requiredAgent.id}/runtime/preflight`,
    });
    expect(requiredHttpPreflight.statusCode).toBe(200);
    expect(requiredHttpPreflight.json()).toMatchObject({
      ready: false,
      configured: [],
      missing: [
        {
          key: "GITHUB_TOKEN",
          label: "GitHub",
          reconnect: true,
          canConnect: true,
        },
      ],
    });
  } finally {
    sandboxSpy.mockRestore();
  }
});

test("asks to reconnect on a stale refresh grant while surfacing admin misconfiguration and GitHub outages", async () => {
  expect((await complete(await start())).statusCode).toBe(200);
  const owner = {
    organizationId,
    userId: user.id,
    credentialId: "github-user",
    scope: "personal" as const,
  };
  const stored = JSON.parse(
    (await RuntimeCredentialConnectionModel.resolveValue(owner)) ?? "null",
  );
  await RuntimeCredentialConnectionModel.upsert({
    ...owner,
    value: JSON.stringify({ ...stored, expiresAt: Date.now() - 1 }),
  });

  const runtime = {
    agentId: randomUUID(),
    secretId: null,
    credentials: [
      {
        key: "GITHUB_TOKEN",
        scope: "per_user" as const,
        credentialId: "github-user",
        label: "GitHub",
        required: false,
      },
    ],
  };

  for (const oauthError of [
    "bad_refresh_token",
    "invalid_grant",
    "expired_token",
  ]) {
    server.use(
      http.post("https://github.com/login/oauth/access_token", () =>
        HttpResponse.json({
          error: oauthError,
          error_description:
            "The refresh token passed is incorrect or expired.",
        }),
      ),
    );
    const launchCheck = await preflightAgentRuntimeCredentials({
      runtime,
      organizationId,
      userId: user.id,
    });
    expect(launchCheck.missing).toEqual([]);
    const setupCheck = await preflightAgentRuntimeCredentials({
      runtime,
      organizationId,
      userId: user.id,
      reportOptionalReconnect: true,
    });
    expect(setupCheck.missing).toEqual([
      expect.objectContaining({
        key: "GITHUB_TOKEN",
        label: "GitHub",
        reconnect: true,
      }),
    ]);
    const launch = await resolveAgentRuntimeCredentials({
      runtime,
      organizationId,
      userId: user.id,
    });
    expect(launch.env.GITHUB_TOKEN).toBeUndefined();
    expect(launch.missing).toEqual([]);
  }

  // Invalid OAuth client credentials on the GitHub App -> surfaces 400 instead of reconnect.
  server.use(
    http.post("https://github.com/login/oauth/access_token", () =>
      HttpResponse.json({
        error: "incorrect_client_credentials",
        error_description:
          "The client_id and/or client_secret passed are incorrect.",
      }),
    ),
  );
  await expect(
    preflightAgentRuntimeCredentials({
      runtime,
      organizationId,
      userId: user.id,
    }),
  ).rejects.toMatchObject({
    statusCode: 400,
    message:
      "GitHub authorization failed. Connect GitHub again and ensure expiring user tokens are enabled.",
  });

  // Transient GitHub 502 or malformed HTTP-200 body -> surfaces 502 instead of 400 or reconnect.
  const callbackFlow = await start();
  server.use(
    http.post(
      "https://github.com/login/oauth/access_token",
      () =>
        new HttpResponse("<html>upstream proxy error</html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
    ),
  );
  const malformedCallback = await complete(callbackFlow);
  expect(malformedCallback.statusCode).toBe(502);
  await expect(
    resolveAgentRuntimeCredentials({
      runtime,
      organizationId,
      userId: user.id,
    }),
  ).rejects.toMatchObject({
    statusCode: 502,
    message: "Could not exchange GitHub authorization token",
  });

  server.use(
    http.post("https://github.com/login/oauth/access_token", () =>
      HttpResponse.json({ message: "Bad Gateway" }, { status: 502 }),
    ),
  );
  await expect(
    resolveAgentRuntimeCredentials({
      runtime,
      organizationId,
      userId: user.id,
    }),
  ).rejects.toMatchObject({
    statusCode: 502,
    message: "Could not exchange GitHub authorization token",
  });

  // Missing admin OAuth client secret / missing OAuth client ID -> surfaces 400.
  await setRuntimeCredentialConnection({
    organizationId,
    userId: user.id,
    credentialId: "repository-app",
    scope: "organization",
    value:
      "-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----",
  });
  await expect(
    preflightAgentRuntimeCredentials({
      runtime,
      organizationId,
      userId: user.id,
    }),
  ).rejects.toMatchObject({
    statusCode: 400,
    message: "An administrator must connect the GitHub App OAuth client secret",
  });

  await updateRuntimeCredentialDefinition({
    organizationId,
    key: "repository-app",
    definition: { githubClientId: null },
  });
  await expect(
    preflightAgentRuntimeCredentials({
      runtime,
      organizationId,
      userId: user.id,
    }),
  ).rejects.toMatchObject({
    statusCode: 400,
    message:
      "Configure an organization GitHub.com App with an OAuth client ID first",
  });
});

async function start() {
  const result = await app.inject({
    method: "POST",
    url: "/api/credentials/github-user/github/start",
  });
  expect(result.statusCode).toBe(200);
  return new URL(result.json().authorizationUrl);
}
async function complete(url: URL) {
  return app.inject({
    method: "POST",
    url: "/api/credentials/github/callback",
    payload: { state: url.searchParams.get("state"), code: "test-code" },
  });
}
