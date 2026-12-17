import { expect, test } from "./fixtures";

// A browser's page translation re-parents text nodes into <font> wrappers.
// React still holds the original nodes, so a text node that it later removes
// or replaces crashes the page. The Connect page changes most of its text
// when the app signs in: it must do so after a translation too.

const SIGNED_IN = {
  appSignedIn: true,
  clients: [
    {
      clientId: "claude-code",
      name: "Claude Code",
      lastConnectedAt: "2026-01-02T00:00:00.000Z",
      deviceNames: ["work-laptop"],
      lastSeenAt: null,
      parts: [{ part: "tools", label: "MCP gateway", state: "done" }],
    },
  ],
};

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 375, height: 812 },
]) {
  for (const translation of ["reparented", "replaced"]) {
    test(`shows the app as connected after ${translation} translation text at ${viewport.width}px`, async ({
      page,
      mswControl,
    }) => {
      await page.setViewportSize(viewport);
      await page.goto("/connection");
      await expect(
        page.getByText("Your agents and computers show up here"),
      ).toBeVisible();

      const wrapped = await page
        .locator("main")
        .evaluate((element, translation) => {
          const walker = document.createTreeWalker(
            element,
            NodeFilter.SHOW_TEXT,
          );
          const textNodes: Node[] = [];
          while (walker.nextNode()) {
            const node = walker.currentNode;
            if (
              node.textContent?.trim() &&
              !node.parentElement?.closest("font, svg, script, style")
            ) {
              textNodes.push(node);
            }
          }
          for (const node of textNodes) {
            const wrapper = document.createElement("font");
            node.parentNode?.replaceChild(wrapper, node);
            wrapper.appendChild(
              translation === "reparented"
                ? node
                : document.createTextNode(node.textContent ?? ""),
            );
          }
          return textNodes.length;
        }, translation);
      expect(wrapped).toBeGreaterThan(0);

      // The app signs in: the tab that approved it tells this one.
      await mswControl.use({
        method: "get",
        url: "/api/connected-clients",
        body: SIGNED_IN,
      });
      await page.evaluate(() => {
        const channel = new BroadcastChannel("connect-signal");
        channel.postMessage({ type: "connected" });
        channel.close();
      });

      await expect(
        page.getByRole("heading", { name: "The Archestra app is connected" }),
      ).toBeVisible();
      await expect(
        page.getByRole("heading", { name: "Your agents" }),
      ).toBeVisible();
      await expect(
        page.getByRole("row", { name: /Claude Code/ }),
      ).toBeVisible();
    });
  }
}
