import { render, screen, within } from "@testing-library/react";
import { useEffect } from "react";
import { beforeEach, expect, test, vi } from "vitest";

vi.mock("@/lib/navigation");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/hooks/use-app-name");
vi.mock("./settings-tabs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./settings-tabs")>()),
  useSettingsTabs: () => [{ label: "Roles", href: "/settings/roles" }],
}));
vi.mock("@/lib/secrets.query", () => ({
  useSecretsType: () => ({ data: undefined }),
}));

import { ListReturnUrlTracker } from "@/lib/hooks/use-list-return-url";
import { usePathname, useSearchParams } from "@/lib/navigation";
import SettingsLayout, {
  type SettingsPageHeader,
  useSetSettingsPageHeader,
} from "./layout";

function at(pathname: string, query = "") {
  vi.mocked(usePathname).mockReturnValue(pathname);
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(query) as ReturnType<typeof useSearchParams>,
  );
}

/** A page under the layout that names its record, as the real pages do. */
function RecordPage({ header }: { header?: SettingsPageHeader }) {
  const setPageHeader = useSetSettingsPageHeader();
  useEffect(() => {
    if (header) setPageHeader(header);
    return () => setPageHeader(null);
  }, [setPageHeader, header]);
  return <p>Record</p>;
}

const trail = () => screen.getByRole("navigation", { name: "Breadcrumb" });

beforeEach(() => {
  window.sessionStorage.clear();
});

test("a record's edit page leads back to the record and to its list", async () => {
  at("/settings/roles/role-1/edit");
  const header: SettingsPageHeader = {
    title: "Edit Auditor",
    breadcrumb: [
      { label: "Auditor", href: "/settings/roles/role-1" },
      { label: "Edit" },
    ],
  };
  render(
    <SettingsLayout>
      <RecordPage header={header} />
    </SettingsLayout>,
  );

  expect(await within(trail()).findByText("Edit")).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(trail()).toHaveTextContent("Settings/Roles/Auditor/Edit");
  expect(within(trail()).getByRole("link", { name: "Roles" })).toHaveAttribute(
    "href",
    "/settings/roles",
  );
  expect(
    within(trail()).getByRole("link", { name: "Auditor" }),
  ).toHaveAttribute("href", "/settings/roles/role-1");
  // The page that is open and the "Settings" root are not links.
  expect(within(trail()).getAllByRole("link")).toHaveLength(2);
});

test("until the record has loaded, the trail still leads back to the list", () => {
  at("/settings/roles/role-1");
  render(
    <SettingsLayout>
      <RecordPage />
    </SettingsLayout>,
  );

  expect(trail()).toHaveTextContent(/^Settings\/Roles$/);
  expect(within(trail()).getByRole("link", { name: "Roles" })).toHaveAttribute(
    "href",
    "/settings/roles",
  );
});

test("the list opens with the search it was left with", async () => {
  at("/settings/roles", "search=audit");
  const list = render(<ListReturnUrlTracker />);
  list.unmount();

  at("/settings/roles/role-1");
  render(
    <SettingsLayout>
      <RecordPage
        header={{ title: "Auditor", breadcrumb: [{ label: "Auditor" }] }}
      />
    </SettingsLayout>,
  );

  expect(
    await within(trail()).findByRole("link", { name: "Roles" }),
  ).toHaveAttribute("href", "/settings/roles?search=audit");
});

test("a section's own page has no trail: its menu says where it is", () => {
  at("/settings/roles");
  render(
    <SettingsLayout>
      <p>Roles list</p>
    </SettingsLayout>,
  );

  expect(screen.getByText("Roles list")).toBeVisible();
  expect(screen.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
});
