import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePermissionMap } from "@/lib/auth/auth.query";
import { useTeamLimitAccess } from "@/lib/limits-access";
import { usePathname } from "@/lib/navigation";
import CostsLayout from "./layout";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/limits-access");

vi.mock("@/components/page-layout", () => ({
  PageLayout: ({
    tabs,
    children,
  }: {
    tabs?: { label: React.ReactNode; href: string }[];
    children: React.ReactNode;
  }) => (
    <div>
      <div data-testid="tabs">
        {(tabs ?? []).map((tab) => tab.href).join(",")}
      </div>
      {children}
    </div>
  ),
}));

vi.mock("@/components/external-docs-link", () => ({
  ExternalDocsLink: ({ children }: { children: React.ReactNode }) => (
    <span>{children}</span>
  ),
}));

const setPermissions = (map: Record<string, boolean>) => {
  vi.mocked(usePermissionMap).mockReturnValue(
    map as unknown as ReturnType<typeof usePermissionMap>,
  );
};

describe("CostsLayout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(usePathname).mockReturnValue("/llm/limits");
    vi.mocked(useTeamLimitAccess).mockReturnValue({
      canRead: false,
      isTeamAdmin: false,
    } as ReturnType<typeof useTeamLimitAccess>);
  });

  it("offers Limits and FinOps Export to a reader of both", () => {
    setPermissions({ "/llm/limits": true, "/llm/cost-exports": true });

    render(<CostsLayout>content</CostsLayout>);

    const tabs = screen.getByTestId("tabs");
    expect(tabs).toHaveTextContent("/llm/limits");
    expect(tabs).toHaveTextContent("/llm/cost-exports");
    expect(tabs).not.toHaveTextContent("/usage");
  });

  it("shows no tab bar to a reader of one page", () => {
    setPermissions({ "/llm/limits": true, "/llm/cost-exports": false });

    render(<CostsLayout>content</CostsLayout>);

    expect(screen.getByTestId("tabs")).toBeEmptyDOMElement();
  });

  it("opens Limits to a team admin who may read their teams' limits", () => {
    setPermissions({ "/llm/limits": false, "/llm/cost-exports": true });
    vi.mocked(useTeamLimitAccess).mockReturnValue({
      canRead: true,
      isTeamAdmin: true,
    } as ReturnType<typeof useTeamLimitAccess>);

    render(<CostsLayout>content</CostsLayout>);

    expect(screen.getByTestId("tabs")).toHaveTextContent("/llm/limits");
  });
});
