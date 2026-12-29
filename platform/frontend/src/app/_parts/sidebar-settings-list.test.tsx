import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  SETTINGS_SIDEBAR_GROUPS,
  useSettingsSidebarGroups,
} from "@/app/settings/settings-tabs";
import { useSearchParams } from "@/lib/navigation";
import { SidebarSettingsList } from "./sidebar-settings-list";

vi.mock("@/lib/navigation");
vi.mock("@/app/settings/settings-tabs", async (importActual) => ({
  ...(await importActual<typeof import("@/app/settings/settings-tabs")>()),
  useSettingsSidebarGroups: vi.fn(),
}));
vi.mock("@/app/settings/messaging-channels/_parts/messaging-providers", () => ({
  useMessagingProviders: () => [],
}));

beforeEach(() => {
  vi.mocked(useSettingsSidebarGroups).mockReturnValue(SETTINGS_SIDEBAR_GROUPS);
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as ReturnType<typeof useSearchParams>,
  );
});

const row = (name: string) =>
  screen.getByRole("link", { name: new RegExp(`^${name}`) });

describe("SidebarSettingsList", () => {
  it("has no Overview row and selects the open settings page", () => {
    render(<SidebarSettingsList pathname="/settings/appearance/branding" />);
    expect(screen.queryByRole("link", { name: /^Overview/ })).toBeNull();
    expect(row("Branding")).toHaveAttribute("aria-current", "page");
  });
});
