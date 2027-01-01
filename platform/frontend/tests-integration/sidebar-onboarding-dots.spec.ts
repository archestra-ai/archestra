import { expect, test } from "./fixtures";

for (const theme of ["light", "dark"]) {
  test(`a new page in chat has a dot that clears on visit (${theme})`, async ({
    page,
    mswControl,
  }) => {
    await page.addInitScript(
      (theme) => localStorage.setItem("theme", theme),
      theme,
    );
    await mswControl.use({
      method: "get",
      url: "/api/onboarding/seen-nav-items",
      body: { items: [] },
    });
    await page.goto("/chat");
    const projects = page
      .getByRole("navigation", { name: "Chat", exact: true })
      .getByRole("link", { name: /Projects/ });
    const dot = projects.getByTestId("onboarding-dot");
    await expect(dot).toBeVisible();
    await expect(projects).toHaveAccessibleName(/new items available/);
    await mswControl.registerMany([
      {
        method: "post",
        url: "/api/onboarding/seen-nav-items",
        body: { items: ["nav:projects"] },
      },
      {
        method: "get",
        url: "/api/onboarding/seen-nav-items",
        body: { items: ["nav:projects"] },
      },
    ]);
    await projects.click();
    await expect(page).toHaveURL(/\/projects$/);
    await expect(dot).toHaveCount(0);
    await expect(projects).not.toHaveAccessibleName(/new items available/);
  });
}
