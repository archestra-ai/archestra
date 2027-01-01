import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { type DesignMode, nextPages } from "@/lib/next-pages";
import {
  useOrganization,
  useUpdateAppearanceSettings,
} from "@/lib/organization.query";
import { DesignSwitchRow } from "./design-switch-row";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/organization.query");

const mutate = vi.fn();

function renderRow({ mode, admin }: { mode: DesignMode; admin: boolean }) {
  vi.mocked(useOrganization).mockReturnValue({
    data: { designMode: mode },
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
    vi.spyOn(nextPages, "needsReloadFor").mockReturnValue(false);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("gives a member the switch alone, on in the new design", () => {
    renderRow({ mode: "choice", admin: false });
    expect(theSwitch()).toBeChecked();
    expect(theSwitch()).toBeEnabled();
    expect(menuButton()).toBeNull();
  });

  it("is off in the old design", () => {
    vi.spyOn(nextPages, "isOldDesign", "get").mockReturnValue(true);
    renderRow({ mode: "choice", admin: false });
    expect(theSwitch()).not.toBeChecked();
  });

  it("shows a member nothing when one design is set for everyone", () => {
    renderRow({ mode: "old", admin: false });
    expect(theSwitch()).toBeNull();
  });

  it("lets an administrator set one design for everyone", async () => {
    renderRow({ mode: "choice", admin: true });
    await userEvent.click(menuButton() as HTMLElement);
    expect(
      screen.getByRole("menuitemcheckbox", { name: "Let people choose" }),
    ).toBeChecked();
    await userEvent.click(
      screen.getByRole("menuitemcheckbox", { name: "Force off for all" }),
    );
    expect(mutate).toHaveBeenCalledWith({ designMode: "old" });
  });

  it("keeps an administrator's menu, and not the switch, while one design is set", () => {
    renderRow({ mode: "new", admin: true });
    expect(theSwitch()).toBeDisabled();
    expect(menuButton()).toBeEnabled();
  });
});
