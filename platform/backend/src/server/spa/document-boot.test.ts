import type { DocumentSeedId } from "@archestra/shared/document-seed";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, test } from "vitest";
import { resolveDocumentBoot } from "./document-boot";

const CONVERSATION = "0b8f2c1e-5a4d-4c3b-9e2f-1a2b3c4d5e6f";
const SESSION = {
  user: { id: "u1", email: "member@example.com" },
  session: { id: "s1", userId: "u1", token: "secret-token" },
};

let api: FastifyInstance;

afterEach(async () => {
  await api?.close();
});

/**
 * An API that answers the document's reads. `answers` replaces one path's
 * handler; every other read gets `{ from: <path> }`.
 */
async function startApi(
  answers: Record<
    string,
    (reply: { code(status: number): unknown }) => unknown
  > = {},
  features: Record<string, boolean> = {},
): Promise<{ requested: string[] }> {
  const requested: string[] = [];
  api = Fastify();
  api.get("/api/*", async (request, reply) => {
    requested.push(request.url);
    const path = request.url.split("?")[0];
    if (answers[path]) return answers[path](reply);
    if (path === "/api/auth/get-session") return SESSION;
    if (path === "/api/bootstrap") return { config: { features } };
    return { from: path };
  });
  api.get("/chat", async (request) => resolveDocumentBoot(api, request));
  api.get("/connection", async (request) => resolveDocumentBoot(api, request));
  api.get("/chat/:id", async (request) => resolveDocumentBoot(api, request));
  await api.ready();
  return { requested };
}

async function bootFor(
  url: string,
  cookie = "archestra.session_token=abc",
  browser: Record<string, string> = {},
) {
  const response = await api.inject({
    method: "GET",
    url,
    headers: { ...browser, ...(cookie ? { cookie } : {}) },
  });
  return response.json() as Awaited<ReturnType<typeof resolveDocumentBoot>>;
}

function seedIds(boot: Awaited<ReturnType<typeof bootFor>>): DocumentSeedId[] {
  return (boot.shell?.seeds ?? []).map(({ id }) => id).sort();
}

describe("resolveDocumentBoot", () => {
  test("a visitor without a session cookie gets no seed and costs no reads", async () => {
    const { requested } = await startApi();

    const boot = await bootFor("/chat", "");

    expect(boot.shell).toBeNull();
    expect(requested).toEqual([]);
  });

  test("a signed-in visitor's new chat carries the shell's reads and the composer", async () => {
    await startApi();

    const boot = await bootFor("/chat");

    expect(boot.shell?.session.session).toEqual({ id: "s1", userId: "u1" });
    expect(JSON.stringify(boot)).not.toContain("secret-token");
    expect(seedIds(boot)).toEqual([
      "defaultCredentialsStatus",
      "k8sCapabilities",
      "newChatComposer",
      "sidebarConversations",
      "sidebarPinnedApps",
      "sidebarPinnedProjects",
      "siteNotification",
    ]);
    expect(
      boot.shell?.seeds.find(({ id }) => id === "newChatComposer")?.data,
    ).toEqual({ from: "/api/bootstrap/new-chat" });
  });

  test("reads behind a feature are made once the bootstrap says it is on", async () => {
    const { requested } = await startApi(
      {},
      { agentRuntime: true, openappaEnabled: true },
    );

    const boot = await bootFor("/chat");

    expect(seedIds(boot)).toEqual(
      expect.arrayContaining([
        "guardrailsDeployment",
        "sidebarPinnedRuns",
        "sidebarRecentRuns",
      ]),
    );
    // No read is made twice.
    expect(new Set(requested).size).toBe(requested.length);
  });

  test("a conversation's page carries the conversation, read as the visitor", async () => {
    const { requested } = await startApi({
      [`/api/bootstrap/conversation/${CONVERSATION}`]: () => ({
        conversation: { id: CONVERSATION, encryptedChat: null },
        composer: {},
      }),
    });

    const boot = await bootFor(`/chat/${CONVERSATION}?x=1`);

    expect(seedIds(boot)).toContain("conversation");
    expect(seedIds(boot)).not.toContain("newChatComposer");
    expect(requested).toContain(`/api/bootstrap/conversation/${CONVERSATION}`);
  });

  test("an encrypted conversation stays out of the document", async () => {
    await startApi({
      [`/api/bootstrap/conversation/${CONVERSATION}`]: () => ({
        conversation: { id: CONVERSATION, encryptedChat: "cipher" },
        composer: {},
      }),
    });

    const boot = await bootFor(`/chat/${CONVERSATION}`);

    expect(seedIds(boot)).not.toContain("conversation");
    expect(JSON.stringify(boot)).not.toContain("cipher");
  });

  test("a read the visitor may not make is left out; the rest are kept", async () => {
    await startApi({
      "/api/projects": (reply) => {
        reply.code(403);
        return { error: "forbidden" };
      },
      "/api/apps": () => {
        throw new Error("apps are down");
      },
    });

    const boot = await bootFor("/chat");

    expect(seedIds(boot)).not.toContain("sidebarPinnedProjects");
    expect(seedIds(boot)).not.toContain("sidebarPinnedApps");
    expect(seedIds(boot)).toContain("sidebarConversations");
  });

  test("a read that answers with nothing is seeded as nothing", async () => {
    await startApi({ "/api/site-notification": () => null });

    const boot = await bootFor("/chat");

    expect(
      boot.shell?.seeds.find(({ id }) => id === "siteNotification"),
    ).toEqual({ id: "siteNotification", data: null });
  });

  test.each<{ browser: Record<string, string>; platform: string }>([
    {
      browser: { "sec-ch-ua-platform": '"Windows"', "user-agent": "Macintosh" },
      platform: "windows",
    },
    {
      browser: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64)" },
      platform: "linux",
    },
  ])(
    "the Connect page carries the $platform manifest for a browser on it",
    async ({ browser, platform }) => {
      const { requested } = await startApi();

      const boot = await bootFor("/connection", undefined, browser);

      expect(seedIds(boot)).toEqual(
        expect.arrayContaining([
          `connectManifest:${platform}`,
          "connectedClients",
          "connectedDevices",
        ]),
      );
      expect(requested).toContain(
        `/api/archestra-cli/connect-manifest?platform=${platform}`,
      );
    },
  );

  // A rate limit per address would otherwise count every visitor's reads as
  // one visitor's.
  test("the reads come from the visitor's address", async () => {
    const addresses = new Set<string>();
    api = Fastify();
    api.get("/api/*", async (request) => {
      addresses.add(request.ip);
      return SESSION;
    });
    api.get("/chat", async (request) => resolveDocumentBoot(api, request));

    await api.inject({
      method: "GET",
      url: "/chat",
      remoteAddress: "203.0.113.7",
      headers: { cookie: "archestra.session_token=abc" },
    });

    expect([...addresses]).toEqual(["203.0.113.7"]);
  });

  test("a refused session gets no seed at all", async () => {
    await startApi({ "/api/auth/get-session": () => null });

    expect((await bootFor("/chat")).shell).toBeNull();
  });
});
