import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { nextPages } from "@/lib/next-pages";
import {
  useOrganization,
  useUpdateAppearanceSettings,
} from "@/lib/organization.query";
import { DesignSwitchRow } from "./design-switch-row";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/organization.query");

const RESET = { design: "old", at: "2026-01-01T00:00:00.000Z" };

const mutate = vi.fn();

function renderRow({ admin }: { admin: boolean }) {
  vi.mocked(useOrganization).mockReturnValue({
    data: { designReset: RESET },
  } as ReturnType<typeof useOrganization>);
  vi.mocked(useHasPermissions).mockReturnValue({
    data: admin,
  } as ReturnType<typeof useHasPermissions>);
  render(<DesignSwitchRow />);
}

const theSwitch = () => screen.queryByRole("switch", { name: "New design" });
const menuButton = () =>
  screen.queryByRole("button", { name: "New design for everyone" });

describe("DesignSwitchRow", () => {
  beforeEach(() => {
    mutate.mockClear();
    vi.mocked(useUpdateAppearanceSettings).mockReturnValue({
      mutate,
      isPending: false,
    } as unknown as ReturnType<typeof useUpdateAppearanceSettings>);
    vi.spyOn(nextPages, "followReset").mockReturnValue(false);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("gives a member the switch alone, on in the new design", () => {
    renderRow({ admin: false });
    expect(theSwitch()).toBeChecked();
    expect(theSwitch()).toBeEnabled();
    expect(menuButton()).toBeNull();
  });

  it("is off in the old design", () => {
    vi.spyOn(nextPages, "isOldDesign", "get").mockReturnValue(true);
    renderRow({ admin: false });
    expect(theSwitch()).not.toBeChecked();
  });

  it("lets an administrator move everyone to one design", async () => {
    renderRow({ admin: true });
    await userEvent.click(menuButton() as HTMLElement);
    expect(
      screen.getAllByRole("menuitem").map((item) => item.textContent),
    ).toEqual(["Force on for all", "Force off for all"]);
    await userEvent.click(
      screen.getByRole("menuitem", { name: "Force off for all" }),
    );
    expect(mutate).toHaveBeenCalledWith({ designForEveryone: "old" });
  });

  it("leaves everyone their own switch afterwards", () => {
    renderRow({ admin: false });
    expect(nextPages.followReset).toHaveBeenCalledWith(RESET);
    expect(theSwitch()).toBeEnabled();
  });
});
