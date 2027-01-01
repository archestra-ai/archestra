import { makeAgent } from "../src/mocks/data/agents";
import { makeLlmProviderApiKey } from "../src/mocks/data/llm-keys";
import { expect, test } from "./fixtures";

/**
 * Chat opens over the page the reader is on: a page's "Create in chat" starts
 * a message for them to finish, and the sidebar's Chat row leads back to the
 * page as they left it.
 */
test("starts a message from a page, and returns to that page with its filters", async ({
  page,
  mswControl,
}) => {
  const key = makeLlmProviderApiKey({ bestModelId: "model-1" });
  const agent = makeAgent({ modelId: "model-1", llmApiKeyId: key.id });
  await mswControl.registerMany([
    { method: "get", url: "/api/llm-provider-api-keys", body: [key] },
    { method: "get", url: "/api/llm-provider-api-keys/available", body: [key] },
    { method: "get", url: "/api/agents/chat-roster", body: [agent] },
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
  await page.goto("/next/agents?search=a");
  await page.getByRole("link", { name: "Create in chat" }).click();

  const composer = page.getByRole("textbox", {
    name: "What would you like to get done?",
  });
  // In the composer, not sent: no conversation was opened.
  await expect(composer).toHaveValue("Create an agent that ");
  await expect(page).toHaveURL(/\/chat$/);

  const chat = page.getByRole("navigation", { name: "Chat" });
  await expect(chat.getByRole("link", { name: /^New chat/ })).toBeVisible();
  await chat.getByRole("link", { name: "Chat", exact: true }).click();
  await expect(page).toHaveURL(/\/next\/agents\?search=a$/);
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
});
