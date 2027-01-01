import { makeAgent } from "../src/mocks/data/agents";
import { makeUserPermissions } from "../src/mocks/data/auth";
import { makeLlmProviderApiKey } from "../src/mocks/data/llm-keys";
import { makeOrganization } from "../src/mocks/data/organization";
import { expect, test } from "./fixtures";

for (const scenario of [
  { name: "new chat", path: "/chat", canSetDefault: true, hasDefault: false },
  {
    name: "conversation URL",
    path: "/chat/previous-conversation",
    canSetDefault: true,
    hasDefault: false,
  },
  {
    name: "without settings permission",
    path: "/chat/previous-conversation",
    canSetDefault: false,
    hasDefault: false,
  },
  {
    name: "existing organization default",
    path: "/chat/previous-conversation",
    canSetDefault: true,
    hasDefault: true,
  },
  {
    // A first OpenRouter key makes the server set the organization default.
    name: "default set by the server when the key is added",
    path: "/chat",
    canSetDefault: true,
    hasDefault: false,
    serverSetsDefault: true,
  },
]) {
  test(`first provider key setup: ${scenario.name}`, async ({
    page,
    mswControl,
  }) => {
    const { path, canSetDefault, hasDefault } = scenario;
    const serverSetsDefault =
      "serverSetsDefault" in scenario && scenario.serverSetsDefault;
    const key = makeLlmProviderApiKey({ provider: "anthropic" });
    const organization = makeOrganization({
      defaultModelId: hasDefault ? "existing-model" : null,
      defaultLlmApiKeyId: hasDefault ? key.id : null,
    });
    await mswControl.registerMany([
      { method: "get", url: "/api/organization", body: organization },
      {
        method: "get",
        url: "/api/user/permissions",
        body: makeUserPermissions({
          organizationSettings: canSetDefault ? ["read", "update"] : ["read"],
        }),
      },
      { method: "get", url: "/api/members/default-model", body: null },
      { method: "get", url: "/api/projects/labels/keys", body: [] },
      {
        method: "get",
        url: "/api/chat/conversations/previous-conversation/files",
        body: [],
      },
      {
        method: "get",
        url: "/api/chat/conversations/previous-conversation",
        status: 404,
        body: { error: { message: "Conversation not found" } },
      },
      { method: "get", url: "/api/llm-provider-api-keys", body: [] },
      { method: "get", url: "/api/llm-provider-api-keys/available", body: [] },
      { method: "get", url: "/api/agents/chat-roster", body: [makeAgent()] },
      { method: "post", url: "/api/llm-provider-api-keys", body: key },
    ]);

    await page.goto(path);
    await page
      .getByRole("button", { name: "Add API Key", exact: true })
      .click();
    await page
      .getByRole("textbox", { name: /API Key/i })
      .fill("sk-test-onboarding");
    await mswControl.registerMany([
      { method: "get", url: "/api/llm-provider-api-keys", body: [key] },
      {
        method: "get",
        url: "/api/llm-provider-api-keys/available",
        body: [key],
      },
      ...(serverSetsDefault
        ? [
            {
              method: "get" as const,
              url: "/api/organization",
              body: {
                ...organization,
                defaultModelId: "openrouter-free",
                defaultLlmApiKeyId: key.id,
              },
            },
          ]
        : []),
    ]);
    const picker = page.getByRole("dialog", {
      name: "Choose a default model",
    });
    const expectStep = canSetDefault && !hasDefault && !serverSetsDefault;
    // Where the step does not apply, the picker must not show even briefly.
    const pickerFlashed = expectStep
      ? Promise.resolve(false)
      : picker.waitFor({ state: "visible", timeout: 2_000 }).then(
          () => true,
          () => false,
        );
    await page.getByRole("button", { name: "Test & Create" }).click();
    expect(await pickerFlashed).toBe(false);
    if (expectStep) {
      await expect(page).toHaveURL(new RegExp(`${path}$`));

      // The model picker opens on its own once the key is added.
      await expect(picker).toBeVisible();
      await expect(
        page.getByRole("textbox", { name: "What would you like to get done?" }),
      ).toBeHidden();
      await picker.getByRole("button", { name: "Cancel" }).click();
      // Closing the picker moves focus to the step's button that reopens it.
      await expect(
        page.getByRole("button", { name: "Choose model", exact: true }),
      ).toBeFocused();
      await page.getByRole("button", { name: "Skip for now" }).click();
    }
    await expect(picker).toBeHidden();
    await expect(
      page.getByRole("heading", { name: "Set a default model" }),
    ).toBeHidden();
    await expect(page).toHaveURL(/\/chat$/);
    await expect(
      page.getByRole("textbox", { name: "What would you like to get done?" }),
    ).toBeVisible();

    // Skipping is one-shot: a later visit must not prompt for a default again.
    const nav = page.getByRole("navigation", { name: "Main" });
    await nav.getByRole("link", { name: "Agents", exact: true }).click();
    await expect(page).toHaveURL(/agents$/);
    await nav.getByRole("link", { name: "Chat", exact: true }).click();
    await expect(page).toHaveURL(/\/chat$/);
    await expect(
      page.getByRole("textbox", { name: "What would you like to get done?" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Set a default model" }),
    ).toBeHidden();
  });
}
