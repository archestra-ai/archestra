import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePermissionMap } from "@/lib/auth/auth.query";
import { useTeamLimitAccess } from "@/lib/limits-access";
import UsageLayout from "./layout";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/limits-access");

vi.mock("@/components/page-layout", () => ({
  PageLayout: ({
    title,
    description,
    tabs,
    children,
  }: {
    title?: React.ReactNode;
    description?: React.ReactNode;
    tabs?: { label: React.ReactNode; href: string }[];
    children: React.ReactNode;
  }) => (
    <div>
      <div data-testid="title">{title}</div>
      <div data-testid="description">{description}</div>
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

const setPermissions = ({
  canReadCosts,
  canReadLimits,
  canReadModels = false,
}: {
  canReadCosts: boolean;
  canReadLimits: boolean;
  canReadModels?: boolean;
}) => {
  vi.mocked(usePermissionMap).mockReturnValue({
    "/usage": canReadCosts,
    "/llm/limits": canReadLimits,
    "/llm/models": canReadModels,
  } as unknown as ReturnType<typeof usePermissionMap>);
};

describe("UsageLayout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("scopes a team admin's description to their teams", () => {
    setPermissions({ canReadCosts: false, canReadLimits: false });
    vi.mocked(useTeamLimitAccess).mockReturnValue({
      canRead: true,
      isTeamAdmin: true,
    } as ReturnType<typeof useTeamLimitAccess>);
    render(<UsageLayout>content</UsageLayout>);
    expect(screen.getByTestId("title")).toHaveTextContent("Usage");
    expect(screen.getByTestId("description")).toHaveTextContent(
      /across the teams you administer/i,
    );
  });

  it("offers a team admin Model Settings only when they can open it", () => {
    vi.mocked(useTeamLimitAccess).mockReturnValue({
      canRead: true,
      isTeamAdmin: true,
    } as ReturnType<typeof useTeamLimitAccess>);
    setPermissions({ canReadCosts: false, canReadLimits: false });
    const { unmount } = render(<UsageLayout>content</UsageLayout>);
    expect(
      screen.queryByRole("link", { name: "Model Settings" }),
    ).not.toBeInTheDocument();
    unmount();

    setPermissions({
      canReadCosts: false,
      canReadLimits: false,
      canReadModels: true,
    });
    render(<UsageLayout>content</UsageLayout>);
    expect(
      screen.getByRole("link", { name: "Model Settings" }),
    ).toHaveAttribute("href", "/llm/models");
  });

  it("describes the organization-wide view when the reader may see it", () => {
    setPermissions({
      canReadCosts: true,
      canReadLimits: true,
    });

    render(<UsageLayout>content</UsageLayout>);

    expect(screen.getByTestId("description")).toHaveTextContent(
      /what your organization spends on models/i,
    );
  });
});
