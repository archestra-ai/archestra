import { render, screen } from "@testing-library/react";
import { useEffect, useLayoutEffect } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { usePathname, useSearchParams } from "@/lib/navigation";

vi.mock("@/lib/navigation");
vi.mock("@/lib/hooks/use-app-name");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/organization.query", () => ({
  useOrganizationReadOnOpen: () => true,
}));
vi.mock("@/lib/secrets.query", () => ({
  useSecretsType: () => ({ data: { type: "DB" } }),
}));
// The section list as an admin sees it without Vault: no Secrets entry.
vi.mock("./settings-tabs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./settings-tabs")>()),
  useSettingsTabs: () => [
    { label: "MCP", href: "/settings/mcp" },
    { label: "Agents", href: "/settings/agents" },
    { label: "Roles", href: "/settings/roles" },
  ],
}));

import SettingsLayout, {
  useSetSettingsAction,
  useSetSettingsPageHeader,
} from "./layout";

beforeEach(() => {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as ReturnType<typeof useSearchParams>,
  );
});

function renderAt(pathname: string) {
  vi.mocked(usePathname).mockReturnValue(pathname);
  return render(
    <SettingsLayout>
      <div>page</div>
    </SettingsLayout>,
  );
}

it("names a route the section list leaves out from the route, not as a bare Settings", () => {
  renderAt("/settings/secrets");

  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
    "Secrets",
  );
  expect(
    screen.getByText("The secrets manager this deployment stores secrets in."),
  ).toBeInTheDocument();
});

it("keeps a section's own page under its own header, and an unknown route under Settings", () => {
  const { unmount } = renderAt("/settings/agents/runtimes");
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
    "Runtimes",
  );
  unmount();

  renderAt("/settings/no-such-page");
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
    "Settings",
  );
});

it("keeps a detail page's header and actions when a previous page cleans up in passive useEffect", () => {
  function ListPage() {
    const setActionButton = useSetSettingsAction();
    useEffect(() => {
      setActionButton(<button type="button">Create custom role</button>);
      return () => setActionButton(null);
    }, [setActionButton]);
    return <div>list</div>;
  }

  function EditPage() {
    const setPageHeader = useSetSettingsPageHeader();
    const setActionButton = useSetSettingsAction();
    useEffect(() => {
      setPageHeader({
        title: "Edit M Role 03",
        backLink: <a href="/settings/roles/role-3">Back to role</a>,
      });
      setActionButton(null);
      return () => setPageHeader(null);
    }, [setPageHeader, setActionButton]);
    return <div>edit</div>;
  }

  function DetailPage() {
    const setPageHeader = useSetSettingsPageHeader();
    const setActionButton = useSetSettingsAction();
    useLayoutEffect(() => {
      setPageHeader({
        title: "M Role 03",
        description: "Seeded role 2",
        backLink: <a href="/settings/roles">Back to roles</a>,
      });
      return () => setPageHeader(null);
    }, [setPageHeader]);
    useLayoutEffect(() => {
      setActionButton(<button type="button">Edit</button>);
      return () => setActionButton(null);
    }, [setActionButton]);
    return <div>detail</div>;
  }

  vi.mocked(usePathname).mockReturnValue("/settings/roles");
  const { rerender } = render(
    <SettingsLayout>
      <ListPage />
    </SettingsLayout>,
  );
  expect(
    screen.getByRole("button", { name: "Create custom role" }),
  ).toBeInTheDocument();

  // Navigate from list (useEffect cleanup) -> detail (useLayoutEffect setup)
  vi.mocked(usePathname).mockReturnValue("/settings/roles/role-3");
  rerender(
    <SettingsLayout>
      <DetailPage />
    </SettingsLayout>,
  );
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
    "M Role 03",
  );
  expect(
    screen.getByRole("link", { name: "Back to roles" }),
  ).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Edit" })).toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Create custom role" }),
  ).not.toBeInTheDocument();

  // Navigate to edit -> back to detail (EditPage's useEffect cleanup must not wipe DetailPage's header)
  vi.mocked(usePathname).mockReturnValue("/settings/roles/role-3/edit");
  rerender(
    <SettingsLayout>
      <EditPage />
    </SettingsLayout>,
  );
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
    "Edit M Role 03",
  );
  expect(
    screen.queryByRole("button", { name: "Edit" }),
  ).not.toBeInTheDocument();

  vi.mocked(usePathname).mockReturnValue("/settings/roles/role-3");
  rerender(
    <SettingsLayout>
      <DetailPage />
    </SettingsLayout>,
  );
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
    "M Role 03",
  );
  expect(
    screen.getByRole("link", { name: "Back to roles" }),
  ).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Edit" })).toBeInTheDocument();
});
