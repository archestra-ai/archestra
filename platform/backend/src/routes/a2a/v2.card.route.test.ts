import { vi } from "vitest";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { AgentModel, ModelModel } from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";

const { mockValidateMCPGatewayToken } = vi.hoisted(() => ({
  mockValidateMCPGatewayToken: vi.fn(),
}));

vi.mock("@/routes/mcp-gateway/utils", async () => {
  const actual = await vi.importActual<
    typeof import("@/routes/mcp-gateway/utils")
  >("@/routes/mcp-gateway/utils");
  return {
    ...actual,
    validateMCPGatewayToken: (...args: unknown[]) =>
      mockValidateMCPGatewayToken(...args),
  };
});

describe("a2a v2 AgentCard conformance", () => {
  let app: FastifyInstanceWithZod;
  let agentId: string;
  let cardUrl: string;

  beforeEach(async ({ makeInternalAgent, makeUser, makeMember }) => {
    const agent = await makeInternalAgent();
    const user = await makeUser();
    await makeMember(user.id, agent.organizationId);
    agentId = agent.id;
    cardUrl = `/v2/a2a/${agentId}/.well-known/agent-card.json`;

    mockValidateMCPGatewayToken.mockResolvedValue({
      organizationId: agent.organizationId,
      userId: user.id,
    });

    app = createFastifyInstance();
    const { default: a2aV2Routes } = await import("./v2");
    await app.register(a2aV2Routes);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    mockValidateMCPGatewayToken.mockReset();
    await app.close();
  });

  const fetchCard = (headers: Record<string, string> = {}) =>
    app.inject({
      method: "GET",
      url: cardUrl,
      headers: { authorization: "Bearer test-token", ...headers },
    });

  test("declares how to authenticate", async () => {
    const card = (await fetchCard()).json();

    // Without securitySchemes a client cannot discover how to authenticate.
    expect(Object.keys(card.securitySchemes)).toEqual(
      expect.arrayContaining([
        "platformToken",
        "identityProviderJwt",
        "oauthAccessToken",
      ]),
    );
    for (const scheme of Object.values(card.securitySchemes) as {
      type: string;
      scheme: string;
    }[]) {
      expect(scheme).toMatchObject({ type: "http", scheme: "bearer" });
    }

    // Each scheme is its own alternative — any one of them suffices.
    expect(card.securityRequirements).toEqual(
      Object.keys(card.securitySchemes).map((name) => ({ [name]: [] })),
    );
  });

  test("advertises the file types the agent's model reads", async () => {
    // No pinned model: the common readable set.
    const unpinned = (await fetchCard()).json();
    expect(unpinned.defaultInputModes).toEqual(
      expect.arrayContaining(["text/plain", "image/png", "application/pdf"]),
    );
    expect(unpinned.skills[0].inputModes).toEqual(unpinned.defaultInputModes);

    // A vision model without PDF support says so.
    const model = await ModelModel.create({
      externalId: "openai/a2a-card-vision-test",
      provider: "openai",
      modelId: "a2a-card-vision-test",
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
      supportsToolCalling: true,
      lastSyncedAt: new Date(),
    });
    await AgentModel.update(agentId, { modelId: model.id });

    const pinned = (await fetchCard()).json();
    expect(pinned.defaultInputModes).toEqual(
      expect.arrayContaining(["text/plain", "image/png", "image/jpeg"]),
    );
    expect(pinned.defaultInputModes).not.toContain("application/pdf");
  });

  test("serves an ETag and answers a matching conditional request with 304", async () => {
    const first = await fetchCard();
    const etag = first.headers.etag as string;

    expect(etag).toEqual(expect.any(String));
    expect(first.headers["cache-control"]).toContain("max-age");

    const conditional = await fetchCard({ "if-none-match": etag });
    expect(conditional.statusCode).toBe(304);
    expect(conditional.body).toBe("");
  });

  test("401s carry WWW-Authenticate so a client knows what to retry with", async () => {
    const missing = await app.inject({ method: "GET", url: cardUrl });
    expect(missing.statusCode).toBe(401);
    expect(missing.headers["www-authenticate"]).toContain("Bearer");

    mockValidateMCPGatewayToken.mockResolvedValue(null);
    const invalid = await fetchCard();
    expect(invalid.statusCode).toBe(401);
    expect(invalid.headers["www-authenticate"]).toContain("invalid_token");
  });

  test("advertises https for a non-local host without a forwarded proto", async () => {
    // A proxy that drops x-forwarded-proto must not make us publish a
    // downgrade in the artifact clients dial.
    const remote = (await fetchCard({ host: "agents.example.com" })).json();
    expect(remote.supportedInterfaces[0].url).toMatch(
      /^https:\/\/agents\.example\.com\//,
    );

    const forwarded = (
      await fetchCard({
        host: "agents.example.com",
        "x-forwarded-proto": "http",
      })
    ).json();
    expect(forwarded.supportedInterfaces[0].url).toMatch(/^http:\/\//);

    // Local development keeps plain http.
    const local = (await fetchCard({ host: "localhost:9000" })).json();
    expect(local.supportedInterfaces[0].url).toMatch(/^http:\/\/localhost/);
  });
});

describe("a2a v2 version negotiation", () => {
  let app: FastifyInstanceWithZod;
  let agentId: string;

  beforeEach(async ({ makeInternalAgent, makeUser, makeMember }) => {
    const agent = await makeInternalAgent();
    const user = await makeUser();
    await makeMember(user.id, agent.organizationId);
    agentId = agent.id;

    mockValidateMCPGatewayToken.mockResolvedValue({
      organizationId: agent.organizationId,
      userId: user.id,
    });

    app = createFastifyInstance();
    const { default: a2aV2Routes } = await import("./v2");
    await app.register(a2aV2Routes);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    mockValidateMCPGatewayToken.mockReset();
    await app.close();
  });

  const listTasks = (version?: string) =>
    app.inject({
      method: "POST",
      url: `/v2/a2a/${agentId}`,
      headers: {
        authorization: "Bearer test-token",
        ...(version === undefined ? {} : { "a2a-version": version }),
      },
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "ListTasks",
        params: { pageSize: 1 },
      },
    });

  test.for([
    ["absent", undefined],
    ["empty", ""],
    ["0.3", "0.3"],
    ["1.0", "1.0"],
  ])("serves %s", async ([, version]) => {
    const body = (await listTasks(version as string | undefined)).json();
    expect(body.error).toBeUndefined();
    expect(body.result.tasks).toEqual([]);
  });

  test.for([["2.0"], ["0.5"], ["nonsense"]])(
    "rejects %s with VersionNotSupportedError",
    async ([version]) => {
      const body = (await listTasks(version)).json();
      // Silently serving 1.0 semantics to a client that asked for something
      // else is the failure this guards against.
      expect(body.error.code).toBe(-32009);
      expect(body.error.message).toContain("1.0");
    },
  );

  test("an unknown agent is an invalid parameter, not InvalidAgentResponse", async () => {
    const body = (
      await app.inject({
        method: "POST",
        url: `/v2/a2a/${crypto.randomUUID()}`,
        headers: { authorization: "Bearer test-token" },
        payload: {
          jsonrpc: "2.0",
          id: 1,
          method: "ListTasks",
          params: {},
        },
      })
    ).json();

    // -32006 is the spec's InvalidAgentResponseError, which this is not.
    expect(body.error.code).toBe(-32602);
  });
});
