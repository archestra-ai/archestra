import { vi } from "vitest";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { ConnectedClientModel, ConnectionSetupModel } from "@/models";
import { forgetLastSeen } from "@/services/connected-client";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import type { User } from "@/types";

const DAY_MS = 24 * 60 * 60 * 1000;

// "Last active" scans a person's month of LLM and gateway calls, so the page
// keeps it for a few minutes, with a tombstone for each agent that has none.
describe("GET /api/connected-clients: Last active", () => {
  setupTestCacheManager();

  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let user: User;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    organizationId = (await makeOrganization()).id;
    user = await makeUser();
    await makeMember(user.id, organizationId);

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      (
        request as typeof request & { organizationId: string; user: User }
      ).organizationId = organizationId;
      (request as typeof request & { user: User }).user = user;
    });
    const { default: routes } = await import("./connected-client.routes");
    await app.register(routes);
  });

  afterEach(async () => {
    vi.useRealTimers();
    // A spy left on the model would count the next test's first load.
    vi.restoreAllMocks();
    await app.close();
  });

  test("reads the traffic once, then keeps it, also for an agent that was never active", async ({
    makeAgent,
    makeInteraction,
  }) => {
    await redeem("codex");
    await redeem("claude-code");
    const gateway = await makeAgent({ organizationId });
    await makeInteraction(gateway.id, {
      userId: user.id,
      source: "api",
      externalAgentId: "openai_codex",
      createdAt: new Date(Date.now() - DAY_MS),
    });
    const read = vi.spyOn(ConnectedClientModel, "getLastSeenForUser");

    const first = await listClients();
    const second = await listClients();

    expect(read).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(lastSeenOf(second, "codex")).toEqual(expect.any(String));
    // Claude Code has no traffic: its tombstone answers the second load.
    expect(lastSeenOf(second, "claude-code")).toBeNull();
  });

  test("reads the traffic again for an agent the cached entry does not know", async ({
    makeAgent,
    makeInteraction,
  }) => {
    await redeem("codex");
    await listClients();
    await redeem("claude-code");
    const gateway = await makeAgent({ organizationId });
    await makeInteraction(gateway.id, {
      userId: user.id,
      source: "api",
      externalAgentId: "anthropic_claude_code",
    });
    const read = vi.spyOn(ConnectedClientModel, "getLastSeenForUser");

    const clients = await listClients();

    expect(read).toHaveBeenCalledTimes(1);
    expect(lastSeenOf(clients, "claude-code")).toEqual(expect.any(String));
  });

  test("reads the traffic again once a connect forgot the entry", async ({
    makeAgent,
    makeInteraction,
  }) => {
    await redeem("codex");
    expect(lastSeenOf(await listClients(), "codex")).toBeNull();
    const gateway = await makeAgent({ organizationId });
    await makeInteraction(gateway.id, {
      userId: user.id,
      source: "api",
      externalAgentId: "openai_codex",
    });

    // A redeemed setup or a reported connect forgets it: the agent's first
    // traffic shows at the next load, not minutes later.
    await forgetLastSeen({ organizationId, userId: user.id });

    expect(lastSeenOf(await listClients(), "codex")).toEqual(
      expect.any(String),
    );
  });

  // Connect, a page read, then the agent's first call: the read cached a
  // tombstone, which lives one minute only.
  test("shows a just-connected agent's first call within a minute", async ({
    makeAgent,
    makeInteraction,
  }) => {
    await redeem("codex");
    expect(lastSeenOf(await listClients(), "codex")).toBeNull();
    const gateway = await makeAgent({ organizationId });
    await makeInteraction(gateway.id, {
      userId: user.id,
      source: "api",
      externalAgentId: "openai_codex",
    });

    // Within the minute the tombstone still answers.
    expect(lastSeenOf(await listClients(), "codex")).toBeNull();

    vi.useFakeTimers({ now: Date.now() + 61_000, toFake: ["Date"] });
    expect(lastSeenOf(await listClients(), "codex")).toEqual(
      expect.any(String),
    );
  });

  test("keeps an entry with no tombstone for five minutes", async ({
    makeAgent,
    makeInteraction,
  }) => {
    await redeem("codex");
    const gateway = await makeAgent({ organizationId });
    const call = (createdAt: Date) =>
      makeInteraction(gateway.id, {
        userId: user.id,
        source: "api",
        externalAgentId: "openai_codex",
        createdAt,
      });
    await call(new Date(Date.now() - DAY_MS));
    const first = lastSeenOf(await listClients(), "codex");
    expect(first).toEqual(expect.any(String));
    await call(new Date());

    vi.useFakeTimers({ now: Date.now() + 2 * 60_000, toFake: ["Date"] });
    expect(lastSeenOf(await listClients(), "codex")).toBe(first);

    vi.useFakeTimers({ now: Date.now() + 4 * 60_000, toFake: ["Date"] });
    expect(lastSeenOf(await listClients(), "codex")).not.toBe(first);
  });

  // The Connect page draws from this answer: it must not wait for the scan.
  test("leaves the traffic unread when asked to omit it", async ({
    makeAgent,
    makeInteraction,
  }) => {
    await redeem("codex");
    const gateway = await makeAgent({ organizationId });
    await makeInteraction(gateway.id, {
      userId: user.id,
      source: "api",
      externalAgentId: "openai_codex",
    });
    const read = vi.spyOn(ConnectedClientModel, "getLastSeenForUser");

    const omitted = await listClients("?lastSeen=omit");

    expect(read).not.toHaveBeenCalled();
    expect(omitted.map((client) => client.clientId)).toEqual(["codex"]);
    expect(lastSeenOf(omitted, "codex")).toBeNull();
    // The omitted answer left no tombstone behind.
    expect(lastSeenOf(await listClients(), "codex")).toEqual(
      expect.any(String),
    );
  });

  test("leaves the traffic unread for a person with no agents", async () => {
    const read = vi.spyOn(ConnectedClientModel, "getLastSeenForUser");

    expect(await listClients()).toEqual([]);

    expect(read).not.toHaveBeenCalled();
  });

  test("keeps one person's entry from another's", async ({
    makeUser,
    makeMember,
    makeAgent,
    makeInteraction,
  }) => {
    await redeem("codex");
    const gateway = await makeAgent({ organizationId });
    await makeInteraction(gateway.id, {
      userId: user.id,
      source: "api",
      externalAgentId: "openai_codex",
    });
    expect(lastSeenOf(await listClients(), "codex")).toEqual(
      expect.any(String),
    );

    user = await makeUser();
    await makeMember(user.id, organizationId);
    await redeem("codex");

    expect(lastSeenOf(await listClients(), "codex")).toBeNull();
  });

  async function listClients(query = "") {
    const response = await app.inject({
      method: "GET",
      url: `/api/connected-clients${query}`,
    });
    expect(response.statusCode).toBe(200);
    return response.json().clients as {
      clientId: string;
      lastSeenAt: string | null;
    }[];
  }

  function lastSeenOf(
    clients: { clientId: string; lastSeenAt: string | null }[],
    clientId: string,
  ) {
    return clients.find((client) => client.clientId === clientId)?.lastSeenAt;
  }

  async function redeem(clientId: "claude-code" | "codex") {
    const { rawToken } = await ConnectionSetupModel.create({
      organizationId,
      userId: user.id,
      clientId,
      platform: "macos",
      baseUrl: "http://localhost:9000/v1",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await ConnectionSetupModel.claimByToken({ rawToken });
  }
});
