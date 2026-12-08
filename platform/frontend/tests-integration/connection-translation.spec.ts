import { expect, test } from "./fixtures";

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 375, height: 812 },
]) {
  test(`switches agents after page translation at ${viewport.width}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto("/connection?clientId=claude-code");

    for (const label of ["Cursor", "Claude Code"]) {
      await page.getByRole("button", { name: label, exact: true }).click();
      await expect(
        page.getByRole("complementary", { name: `What ${label} gets` }),
      ).toBeVisible();
    }

    for (const [selectionIndex, label] of [
      "Cursor",
      "Claude Code",
      "Cursor",
    ].entries()) {
      const card = page.getByRole("complementary", {
        name: /^What .+ gets$/,
      });
      const wrapped = await card.evaluate((element) => {
        const heading = element.firstElementChild;
        if (!heading) throw new Error("Agent summary has no heading");
        const walker = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
        const textNodes: Node[] = [];
        while (walker.nextNode()) {
          const node = walker.currentNode;
          if (
            node.textContent?.trim() &&
            !node.parentElement?.closest("font, svg")
          ) {
            textNodes.push(node);
          }
        }
        for (const node of textNodes) {
          const wrapper = document.createElement("font");
          node.parentNode?.replaceChild(wrapper, node);
          wrapper.appendChild(node);
        }
        return textNodes.length;
      });
      if (selectionIndex === 0) expect(wrapped).toBeGreaterThan(0);

      await page.getByRole("button", { name: label, exact: true }).click();

      const selectedCard = page.getByRole("complementary", {
        name: `What ${label} gets`,
      });
      await expect(selectedCard).toBeVisible();
      await expect(selectedCard.locator(":scope > span")).toHaveText(
        `What ${label} gets`,
      );
      await expect(
        selectedCard.getByRole("img", { name: `${label} logo` }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: label, exact: true }),
      ).toHaveAttribute("aria-pressed", "true");
      await expect(
        page.getByRole("region", { name: "Connect", exact: true }),
      ).toBeVisible();
      await expect(page).toHaveURL(
        new RegExp(`clientId=${label === "Cursor" ? "cursor" : "claude-code"}`),
      );
    }
  });
}
