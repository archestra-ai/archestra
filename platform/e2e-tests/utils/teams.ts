import { expect, type Locator, type Page } from "@playwright/test";
import { clickButton } from "./dialogs";

function getTeamRow(page: Page, teamName: string): Locator {
  return page.getByRole("row", {
    name: new RegExp(teamName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"),
  });
}

async function searchForTeam(page: Page, teamName: string): Promise<void> {
  const searchInput = page.getByPlaceholder(/Search teams/i);
  await expect(searchInput).toBeVisible({ timeout: 10_000 });
  await searchInput.fill(teamName);
}

async function getVisibleTeamRow(
  page: Page,
  teamName: string,
): Promise<Locator> {
  await searchForTeam(page, teamName);
  const row = getTeamRow(page, teamName);
  await expect(row).toBeVisible({ timeout: 10_000 });
  return row;
}

export async function clickTeamActionButton(params: {
  page: Page;
  teamName: string;
  actionName: string | RegExp;
}): Promise<void> {
  const row = await getVisibleTeamRow(params.page, params.teamName);
  const actionButton = row.getByRole("button", { name: params.actionName });
  await expect(actionButton).toBeVisible({ timeout: 10_000 });
  await actionButton.click();
}

export async function createTeam(params: {
  page: Page;
  name: string;
  description: string;
}): Promise<void> {
  // The page header's button; an empty Teams table repeats the action.
  const createTeamButton = params.page
    .getByRole("button", { name: "Create team" })
    .first();
  await expect(createTeamButton).toBeVisible({ timeout: 15_000 });
  await expect(createTeamButton).toBeEnabled({ timeout: 10_000 });
  await createTeamButton.click();

  const dialog = params.page.getByRole("dialog");
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await params.page.getByLabel("Team name").fill(params.name);
  await params.page.getByLabel("Description").fill(params.description);
  await dialog.getByRole("button", { name: "Create team" }).click();
  // After a successful create the wizard stays open and advances to the
  // Members step (so members/sync can be configured right away) — wait for
  // the step transition, then close it. Escape rather than Close: the
  // "Team created" toast can sit over the dialog footer on narrow viewports.
  await expect(dialog.getByRole("button", { name: "Members" })).toHaveAttribute(
    "aria-current",
    "step",
    { timeout: 10_000 },
  );
  await params.page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible({ timeout: 10_000 });
  await getVisibleTeamRow(params.page, params.name);
}

export async function deleteTeamByName(
  page: Page,
  teamName: string,
): Promise<void> {
  await clickTeamActionButton({
    page,
    teamName,
    actionName: "Delete",
  });
  await expect(page.getByText(/Are you sure/i)).toBeVisible({ timeout: 5000 });
  await clickButton({ page, options: { name: "Delete", exact: true } });
  await expect(page.getByRole("dialog")).not.toBeVisible({ timeout: 10_000 });
}
