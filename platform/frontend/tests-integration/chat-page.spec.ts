import { makeAgent } from "../src/mocks/data/agents";
import { makeLlmProviderApiKey } from "../src/mocks/data/llm-keys";
import { expect, test } from "./fixtures";
import { makeConversation } from "./helpers/chat-conversation";
import type { MswControl } from "./helpers/msw-control";

/**
 * Chat is a page like any other, and the sidebar keeps its list. A page that
 * creates things can do it in a chat, new or existing, which leads back.
 */
test("creates in a new chat, with the way back", async ({
  page,
  mswControl,
}) => {
  await mockComposer(mswControl);
  await page.goto("/next/agents?search=a");
  await page.getByRole("button", { name: "Add agent" }).click();
  await page
    .getByRole("menuitem", { name: "Create agent in new chat" })
    .click();

  await expect(page).toHaveURL(/\/chat\?.*from=/);
  await expect(
    page.getByRole("textbox", { name: "What would you like to get done?" }),
  ).toHaveValue("Create an agent that ");
  await page
    .getByRole("main")
    .getByRole("link", { name: "Agents", exact: true })
    .click();
  await expect(page).toHaveURL(/\/next\/agents\?search=a$/);
});

test("creates in an existing chat, leaving the message to finish", async ({
  page,
  mswControl,
}) => {
  await mockComposer(mswControl);
  await mockSentChat(mswControl);
  await mockChats(mswControl, [SENT_CHAT]);
  await page.goto("/next/agents");
  await page.getByRole("button", { name: "Add agent" }).click();
  await page
    .getByRole("menuitem", { name: "Create agent in existing chat" })
    .click();
  const list = page.getByRole("dialog", { name: "Choose a chat" });
  await expect(list.getByRole("link", { name: "New chat" })).toHaveCount(0);
  // One chat needs no search.
  await expect(list.getByRole("searchbox")).toHaveCount(0);
  await list.getByRole("link", { name: "New agent" }).click();

  await expect(page).toHaveURL(/\/chat\/1111[-\w]+\?from=/);
  await expect(list).toHaveCount(0);
  await expect(page.getByRole("main").getByRole("textbox").first()).toHaveValue(
    "Create an agent that ",
  );
});

test("offers an existing chat only when there is one", async ({
  page,
  mswControl,
}) => {
  await mockComposer(mswControl);
  await mockChats(mswControl, []);
  const chats = page.waitForResponse(/chat\/conversations\?.*limit=250/);
  await page.goto("/next/agents");
  await chats;
  await page.getByRole("button", { name: "Add agent" }).click();
  await expect(
    page.getByRole("menuitem", { name: "Create agent in new chat" }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: "Create agent in existing chat" }),
  ).toHaveCount(0);
});

test("a prompt's button opens a new chat, past chats with other agents aside", async ({
  page,
  mswControl,
}) => {
  await mockComposer(mswControl, [APPA_KEEPER]);
  await mockNoPolicy(mswControl);
  await mockChats(mswControl, [SENT_CHAT]);
  await page.goto("/next/openappa");
  await page.getByRole("link", { name: "Create my policy" }).click();

  await expect(page).toHaveURL(/\/chat[/?]/);
  await expect(page.getByRole("dialog", { name: "Choose a chat" })).toHaveCount(
    0,
  );
});

test("a prompt's button offers the past chats with its agent", async ({
  page,
  mswControl,
}) => {
  await mockComposer(mswControl, [APPA_KEEPER]);
  await mockNoPolicy(mswControl);
  await mockChats(mswControl, [SENT_CHAT, KEEPER_CHAT]);
  await page.goto("/next/openappa");
  await page.getByRole("link", { name: "Create my policy" }).click();

  const list = page.getByRole("dialog", { name: "Choose a chat" });
  await expect(list.getByRole("link")).toHaveText([
    "New chat",
    KEEPER_CHAT.title,
  ]);
});

test("keeps the way back to Guardrails from a chat that sends its own message, and remembers it", async ({
  page,
  mswControl,
}) => {
  await mockComposer(mswControl);
  await mockSentChat(mswControl);
  const from = encodeURIComponent("/next/openappa/policy");
  await page.goto(
    `/chat?user_prompt=Set%20up%20my%20policy&launch=setUpPolicy&from=${from}`,
  );

  await expect(page).toHaveURL(/\/chat\/1111[-\w]+\?from=/);
  await expect(
    page
      .getByRole("main")
      .getByRole("link", { name: "Guardrails", exact: true }),
  ).toHaveAttribute("href", "/next/openappa/policy");
  // Its button finds this chat again instead of starting another.
  expect(
    await page.evaluate(() =>
      localStorage.getItem("archestra-launched-chat:setUpPolicy"),
    ),
  ).toBe(SENT_CHAT.id);
});

test("keeps the sidebar, and returns to a page with its filters", async ({
  page,
  mswControl,
}) => {
  await mockComposer(mswControl);
  await page.goto("/next/agents?search=zzz");
  const nav = page.getByRole("navigation", { name: "Main" });
  await nav.getByRole("link", { name: "Chat", exact: true }).click();
  await expect(page).toHaveURL(/\/chat$/);
  await expect(
    page.getByRole("heading", { level: 1 }).getByRole("button"),
  ).toBeVisible();

  await nav.getByRole("link", { name: "Agents", exact: true }).click();
  await expect(page).toHaveURL(/\/next\/agents\?search=zzz$/);
});

test("offers what is pinned under the new chat's composer", async ({
  page,
  mswControl,
}) => {
  await mockComposer(mswControl);
  await mswControl.use({
    method: "get",
    url: "/api/projects",
    body: {
      data: [
        {
          id: "project-1",
          name: "Website redesign",
          icon: null,
          pinnedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      pagination: {
        currentPage: 1,
        limit: 100,
        total: 1,
        totalPages: 1,
        hasNext: false,
        hasPrev: false,
      },
    },
  });
  const projectUrl = "/api/projects/project-1";
  await mswControl.registerMany([
    {
      method: "get",
      url: projectUrl,
      body: {
        id: "project-1",
        name: "Website redesign",
        description: null,
        icon: null,
        labels: [],
        viewerRole: "owner",
        pinnedAt: "2026-01-01T00:00:00.000Z",
      },
    },
    ...["conversations", "runs", "files"].map((list) => ({
      method: "get" as const,
      url: `${projectUrl}/${list}`,
      body: [],
    })),
    {
      method: "get",
      url: `${projectUrl}/instructions`,
      body: { content: "" },
    },
  ]);
  await page.goto("/next/agents");
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Chat", exact: true })
    .click();
  const pinned = page.getByRole("region", { name: "Pinned" });
  await expect(
    pinned.getByRole("link", { name: "Website redesign" }),
  ).toHaveAttribute("href", "/projects/project-1");

  // Projects are a tab of chat, and a project leads back to them.
  const tabs = page.getByRole("navigation", { name: "Chat", exact: true });
  await tabs.getByRole("link", { name: "Projects" }).click();
  await expect(page).toHaveURL(/\/projects$/);
  await expect(
    page.getByRole("button", { name: "New project" }).first(),
  ).toBeVisible();
  await page.getByRole("link", { name: "Website redesign" }).first().click();
  await expect(page).toHaveURL(/\/projects\/project-1$/);
  await page
    .getByRole("main")
    .getByRole("link", { name: "Projects", exact: true })
    .click();
  await expect(page).toHaveURL(/\/projects$/);
  await tabs.getByRole("link", { name: "New chat" }).click();
  await expect(page).toHaveURL(/\/chat$/);
});

test("finds a past chat from the chat's name, and starts a new one there", async ({
  page,
  mswControl,
}) => {
  await mockComposer(mswControl);
  const chat = {
    id: "chat-1",
    title: "Weekly metrics review",
    messages: [],
    pinnedAt: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  await mswControl.registerMany([
    { method: "get", url: "/api/chat/conversations", body: [] },
    {
      method: "get",
      url: "/api/chat/conversations",
      query: { search: "metrics" },
      body: [chat],
    },
    { method: "get", url: "/api/chat/conversations/chat-1", body: chat },
    {
      method: "get",
      url: "/api/chat/conversations/chat-1/files",
      body: [],
    },
  ]);
  await page.goto("/chat");
  const title = page.getByRole("heading", { level: 1 }).getByRole("button");
  const list = page.getByRole("dialog", { name: "Chats" });
  const newChat = list.getByRole("link", { name: "New chat" });

  await expect(title).toHaveText("New chat");
  await title.click();
  // This is the new chat already.
  await expect(list.getByText("No past chats")).toBeVisible();
  await expect(newChat).toHaveCount(0);
  await list.getByRole("searchbox", { name: "Search chats" }).fill("metrics");
  await list.getByRole("link", { name: "Weekly metrics review" }).click();

  await expect(page).toHaveURL(/\/chat\/chat-1$/);
  await expect(title).toHaveText("Weekly metrics review");
  await title.click();
  await newChat.click();
  await expect(page).toHaveURL(/\/chat$/);
});

const KEY = makeLlmProviderApiKey({ bestModelId: "model-1" });
const AGENT = makeAgent({ modelId: "model-1", llmApiKeyId: KEY.id });

const SENT_CHAT = makeConversation({
  id: "11111111-1111-4111-8111-111111111111",
  title: "New agent",
  agentId: AGENT.id,
  messageCount: 0,
});

const APPA_KEEPER = makeAgent({
  id: "appa-keeper",
  modelId: "model-1",
  llmApiKeyId: KEY.id,
  builtInAgentConfig: { name: "openappa-configuration-agent" },
});

const KEEPER_CHAT = makeConversation({
  id: "22222222-2222-4222-8222-222222222222",
  title: "Policy for support",
  agentId: APPA_KEEPER.id,
  messageCount: 0,
});

/** Guardrails before a policy is made. */
async function mockNoPolicy(mswControl: MswControl) {
  await mswControl.use({
    method: "get",
    url: "/api/guardrails-policy",
    body: {
      organizationId: "test-org",
      revision: 0,
      content: "",
      contentHash: "",
      updatedAt: null,
      updatedBy: null,
    },
  });
}

/** The chats the reader has. */
async function mockChats(mswControl: MswControl, chats: unknown[]) {
  await mswControl.use({
    method: "get",
    url: "/api/chat/conversations",
    body: chats,
  });
}

/** The chat a sent message starts. */
async function mockSentChat(mswControl: MswControl) {
  await mswControl.registerMany([
    { method: "post", url: "/api/chat/conversations", body: SENT_CHAT },
    {
      method: "get",
      url: `/api/chat/conversations/${SENT_CHAT.id}`,
      body: SENT_CHAT,
    },
    {
      method: "get",
      url: `/api/chat/conversations/${SENT_CHAT.id}/files`,
      body: [],
    },
    { method: "post", url: "/api/chat", body: {} },
  ]);
}

/** What the new chat's composer needs to open: a key, an agent, a model. */
async function mockComposer(
  mswControl: MswControl,
  otherAgents: (typeof AGENT)[] = [],
) {
  const key = KEY;
  const agent = AGENT;
  await mswControl.registerMany([
    { method: "get", url: "/api/llm-provider-api-keys", body: [key] },
    { method: "get", url: "/api/llm-provider-api-keys/available", body: [key] },
    {
      method: "get",
      url: "/api/agents/chat-roster",
      body: [agent, ...otherAgents],
    },
    { method: "get", url: `/api/agents/${agent.id}`, body: agent },
    {
      method: "get",
      url: "/api/llm-models/available",
      body: [
        {
          dbId: "model-1",
          id: "test-model",
          displayName: "Test model",
          provider: "anthropic",
          isFree: false,
          isBest: true,
        },
      ],
    },
    {
      method: "get",
      url: "/api/members/default-model",
      body: { modelId: "model-1", chatApiKeyId: key.id },
    },
  ]);
}
