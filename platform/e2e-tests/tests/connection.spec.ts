import { expect, test } from "../fixtures";

// The Connect page has one way in: the app a person installs on their
// computer. The page shows what the organization has ready, and the
// person's agents or where those will be.
test("the Connect page offers the app and shows what is ready", async ({
  page,
  goToPage,
}) => {
  await goToPage(page, "/connection");

  await expect(
    page.getByRole("heading", { name: /Bring the agents on your computer/ }),
  ).toBeVisible({ timeout: 20_000 });
  // A deployment that serves the app offers its download; one that does not
  // says so. Either way the page has no per-agent setup.
  await expect(
    page
      .getByRole("link", { name: /^Get the .+ app$/ })
      .or(page.getByText(/app is not available here yet/)),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Ready for you now" }),
  ).toBeVisible();
  // Their agents, or where those will be.
  await expect(
    page.getByRole("heading", { name: /^(After you connect|Your agents)$/ }),
  ).toBeVisible();
});
