import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePermissionMap } from "@/lib/auth/auth.query";
import { useTeamLimitAccess } from "@/lib/limits-access";
import { CostManagementPage } from "./cost-management-page";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/limits-access");

const redirect = vi.fn();
vi.mock("@/components/client-redirect", () => ({
  ClientRedirect: ({ to }: { to: string }) => {
    redirect(to);
    return null;
  },
}));

vi.mock("@/components/kit/page-header", () => ({
  PAGE_COLUMN_CLASS: "",
  PageBar: ({
    title,
    tabs,
    actions,
  }: {
    title: string;
    tabs?: { items: { label: string; href: string }[] };
    actions?: React.ReactNode;
  }) => (
    <div>
      <h1>{title}</h1>
      <div data-testid="tabs">
        {(tabs?.items ?? []).map((tab) => `${tab.label}=${tab.href}`).join(",")}
      </div>
      {actions}
    </div>
  ),
}));

const setPermissions = (map: Record<string, boolean> | null) => {
  vi.mocked(usePermissionMap).mockReturnValue(
    map as unknown as ReturnType<typeof usePermissionMap>,
  );
};

const renderTab = (tab: "overview" | "exports") =>
  render(
    <CostManagementPage tab={tab} actions={<button type="button">Act</button>}>
      content
    </CostManagementPage>,
  );

describe("CostManagementPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useTeamLimitAccess).mockReturnValue({
      canRead: false,
      isPending: false,
    } as ReturnType<typeof useTeamLimitAccess>);
  });

  it("offers Overview and FinOps Export to a reader of both", () => {
    setPermissions({ "/llm/limits": true, "/llm/cost-exports": true });

    renderTab("overview");

    expect(screen.getByTestId("tabs")).toHaveTextContent(
      "Overview=/next/llm/limits,FinOps Export=/next/llm/cost-exports",
    );
    expect(screen.getByText("content")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Act" })).toBeInTheDocument();
  });

  it("shows no tabs to a reader of one page", () => {
    setPermissions({ "/llm/limits": true, "/llm/cost-exports": false });

    renderTab("overview");

    expect(screen.getByTestId("tabs")).toBeEmptyDOMElement();
    expect(screen.getByText("content")).toBeInTheDocument();
  });

  it("counts a team admin who may read their teams' limits as an Overview reader", () => {
    setPermissions({ "/llm/limits": false, "/llm/cost-exports": true });
    vi.mocked(useTeamLimitAccess).mockReturnValue({
      canRead: true,
      isPending: false,
    } as ReturnType<typeof useTeamLimitAccess>);

    renderTab("overview");

    expect(screen.getByTestId("tabs")).toHaveTextContent("Overview");
    expect(redirect).not.toHaveBeenCalled();
  });

  it("sends a reader of FinOps Export only from Overview to it", () => {
    setPermissions({ "/llm/limits": false, "/llm/cost-exports": true });

    renderTab("overview");

    expect(redirect).toHaveBeenCalledWith("/next/llm/cost-exports");
    expect(screen.queryByText("content")).not.toBeInTheDocument();
  });

  it("sends a reader of Overview only from FinOps Export to it", () => {
    setPermissions({ "/llm/limits": true, "/llm/cost-exports": false });

    renderTab("exports");

    expect(redirect).toHaveBeenCalledWith("/next/llm/limits");
  });

  it("tells a reader of neither page so, without the page's actions", () => {
    setPermissions({ "/llm/limits": false, "/llm/cost-exports": false });

    renderTab("overview");

    expect(
      screen.getByText("You don't have access to Cost Management"),
    ).toBeInTheDocument();
    expect(screen.queryByText("content")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Act" })).toBeNull();
  });

  it("renders nothing below the bar while permissions load", () => {
    setPermissions(null);

    renderTab("overview");

    expect(screen.queryByText("content")).not.toBeInTheDocument();
    expect(redirect).not.toHaveBeenCalled();
  });
});
