import { expect, test } from "./fixtures";

/**
 * Chat opens with the page the reader is on, which stays as it was: over it,
 * beside it or in a window, and the sidebar keeps its list.
 */
test("slides over the page and gives it back untouched", async ({ page }) => {
  await page.goto("/next/agents?search=zzz");
  const title = page.getByRole("heading", { name: "Agents", level: 1 });
  await title.evaluate((element) => element.setAttribute("data-kept", ""));
  const chatRow = page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Chat", exact: true });
  await chatRow.click();

  const chat = page.getByRole("region", { name: "Chat" });
  await expect(chat).toBeVisible();
  await expect(page).toHaveURL(/\/chat$/);
  await expect(chatRow).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(chat).toBeHidden();
  await expect(page).toHaveURL(/\/next\/agents\?search=zzz$/);
  // The same element, not the page drawn again.
  await expect(title).toHaveAttribute("data-kept", "");
});

test("stays beside the page while the reader moves between pages", async ({
  page,
}) => {
  await page.goto("/next/agents");
  const nav = page.getByRole("navigation", { name: "Main" });
  await nav.getByRole("link", { name: "Chat", exact: true }).click();
  const chat = page.getByRole("region", { name: "Chat" });
  await chat.getByRole("radio", { name: "Beside" }).click();

  await nav.getByRole("link", { name: "MCPs", exact: true }).click();
  await expect(page).toHaveURL(/\/mcp\/registry/);
  await expect(
    page.getByRole("heading", { name: "MCP Registry", exact: true }),
  ).toBeVisible();
  await expect(chat).toBeVisible();

  await chat.getByRole("button", { name: "Close chat" }).click();
  await expect(chat).toBeHidden();
  await expect(page).toHaveURL(/\/mcp\/registry/);
});

test("opens as the whole page from a direct link", async ({ page }) => {
  await page.goto("/chat");
  await expect(
    page.getByRole("radiogroup", { name: "Chat opens as" }),
  ).toBeVisible();
  await expect(page.getByTestId("chat-pane")).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
});
