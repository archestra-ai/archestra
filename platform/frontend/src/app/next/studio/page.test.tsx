import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useNavPermissionMap } from "@/app/_parts/use-settings-area-access";
import { useConnectNavigation } from "@/lib/hooks/use-connect-navigation";
import NextStudioOverviewPage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/app/_parts/use-settings-area-access");
vi.mock("@/lib/hooks/use-connect-navigation", () => ({
  useConnectNavigation: vi.fn(),
}));
vi.mock("@/app/_parts/connect-nav-icon", () => ({
  ConnectNavIcon: () => null,
}));
vi.mock("@/components/nocturne-icon", () => ({
  NocturneSpinningIcon: () => null,
}));

describe("Studio Overview", () => {
  beforeEach(() => {
    vi.mocked(useNavPermissionMap).mockReturnValue({});
    vi.mocked(useConnectNavigation).mockReturnValue({
      visible: true,
    } as ReturnType<typeof useConnectNavigation>);
  });

  it("lists what Archestra does in five groups, each row linking to its page", () => {
    render(<NextStudioOverviewPage />);
    for (const group of ["Connect", "Build", "Run", "Control", "Observe"]) {
      expect(screen.getByRole("region", { name: group })).toBeInTheDocument();
    }
    const connect = screen.getByRole("region", { name: "Connect" });
    expect(
      within(connect).getByRole("link", { name: "LLM Proxy" }),
    ).toHaveAttribute("href", "/llm/proxy");
    expect(
      within(connect).getByText(
        "Apps and agents call any model through one URL",
      ),
    ).toBeInTheDocument();
  });

  it("leaves out what the reader may not open, and groups left empty", () => {
    vi.mocked(useNavPermissionMap).mockReturnValue({
      "/usage": false,
      "/llm/logs": false,
      "/nocturne": false,
      "/agents": false,
    });
    vi.mocked(useConnectNavigation).mockReturnValue({
      visible: false,
    } as ReturnType<typeof useConnectNavigation>);
    render(<NextStudioOverviewPage />);
    expect(
      screen.queryByRole("region", { name: "Observe" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Agents" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Connect" }),
    ).not.toBeInTheDocument();
  });

  it("waits for permissions before listing anything", () => {
    vi.mocked(useNavPermissionMap).mockReturnValue(null);
    render(<NextStudioOverviewPage />);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });
});
