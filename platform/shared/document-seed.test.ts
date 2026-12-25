import { describe, expect, it } from "vitest";
import {
  conversationIdOfPath,
  documentSeedReads,
  isSeedable,
  runIdOfPath,
} from "./document-seed";

const CONVERSATION = "0b8f2c1e-5a4d-4c3b-9e2f-1a2b3c4d5e6f";
const RUN = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

function idsFor(
  pathname: string,
  search: string | null = null,
  features: Parameters<typeof documentSeedReads>[0]["features"] = {},
) {
  return documentSeedReads({
    pathname,
    search,
    features,
    platform: "macos",
  }).map(({ id }) => id);
}

describe("documentSeedReads", () => {
  it("gives every page the shell's reads", () => {
    expect(idsFor("/settings/account")).toEqual([
      "siteNotification",
      "sidebarConversations",
      "sidebarPinnedProjects",
      "sidebarPinnedApps",
      "defaultCredentialsStatus",
      "k8sCapabilities",
    ]);
  });

  it("asks for the sidebar's lists the way the sidebar does", () => {
    const urls = Object.fromEntries(
      documentSeedReads({
        pathname: "/chat",
        search: null,
        features: { agentRuntime: true },
        platform: "macos",
      }).map(({ id, url }) => [id, url]),
    );

    expect(urls.sidebarConversations).toBe(
      "/api/chat/conversations?includeArtifacts=false&limit=50",
    );
    expect(urls.sidebarPinnedProjects).toBe(
      "/api/projects?pinned=true&limit=100&offset=0",
    );
    expect(urls.sidebarRecentRuns).toBe(
      "/api/agent-runs?limit=20&offset=0&sort=recent&pinned=false",
    );
    expect(urls.sidebarPinnedRuns).toBe(
      "/api/agent-runs?limit=20&offset=0&sort=pinned&pinned=true",
    );
  });

  it("reads runs and the guardrails deployment only where the feature is on", () => {
    expect(idsFor("/chat")).not.toContain("sidebarRecentRuns");
    expect(idsFor("/chat")).not.toContain("guardrailsDeployment");
    expect(
      idsFor("/chat", null, { agentRuntime: true, openappaEnabled: true }),
    ).toEqual(
      expect.arrayContaining([
        "sidebarRecentRuns",
        "sidebarPinnedRuns",
        "guardrailsDeployment",
      ]),
    );
  });

  it("seeds a new chat's composer unless the URL picks the agent or project", () => {
    expect(idsFor("/chat")).toContain("newChatComposer");
    expect(idsFor("/chat", "?prompt=hi")).toContain("newChatComposer");
    expect(idsFor("/chat", "agentId=a1")).not.toContain("newChatComposer");
    expect(idsFor("/chat", "?project=p1")).not.toContain("newChatComposer");
  });

  it("reads the conversation, the run or the registry index its page opens", () => {
    const conversation = documentSeedReads({
      pathname: `/chat/${CONVERSATION}`,
      search: null,
      features: {},
      platform: "macos",
    }).find(({ id }) => id === "conversation");

    expect(conversation?.url).toBe(
      `/api/bootstrap/conversation/${CONVERSATION}`,
    );
    expect(idsFor(`/chat/${CONVERSATION}`)).not.toContain("newChatComposer");
    expect(idsFor(`/chat/runs/${RUN}`)).toContain("agentRun");
    expect(idsFor(`/chat/runs/${RUN}`)).not.toContain("conversation");
    expect(idsFor("/mcp/registry")).toContain("mcpRegistryIssueIndex");
  });

  it.each(["/connection", "/next/connection"])(
    "reads what %s waits for, without when the agents were last active",
    (pathname) => {
      const urls = documentSeedReads({
        pathname,
        search: "?signIn=approved",
        features: {},
        platform: "windows",
      }).map(({ url }) => url);

      expect(urls).toEqual(
        expect.arrayContaining([
          "/api/connected-clients?lastSeen=omit",
          "/api/connected-devices",
          "/api/archestra-cli/connect-manifest?platform=windows",
        ]),
      );
      // The slow read would hold the document back.
      expect(urls).not.toContain("/api/connected-clients");
    },
  );

  it("puts nothing from the path into a request unless it is an id", () => {
    for (const pathname of [
      "/chat/new",
      "/chat/../api/private",
      `/chat/${CONVERSATION}/extra`,
      "/chat/runs/not-an-id",
    ]) {
      expect(conversationIdOfPath(pathname)).toBeNull();
      expect(runIdOfPath(pathname)).toBeNull();
    }
  });
});

describe("isSeedable", () => {
  it("leaves an encrypted conversation to the browser", () => {
    expect(
      isSeedable({
        id: "conversation",
        data: { conversation: { id: CONVERSATION, encryptedChat: "cipher" } },
      }),
    ).toBe(false);
    expect(
      isSeedable({
        id: "conversation",
        data: { conversation: { id: CONVERSATION, encryptedChat: null } },
      }),
    ).toBe(true);
    expect(isSeedable({ id: "siteNotification", data: null })).toBe(true);
  });
});
