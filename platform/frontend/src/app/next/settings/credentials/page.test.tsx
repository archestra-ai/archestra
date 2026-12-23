import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { useFilteredRuntimeCredentials } from "@/lib/runtime-credentials.query";
import NextCredentialsPage from "./page";

vi.mock("@/lib/organization.query");

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/components/kit/access/resource-list-actions", () => ({
  ResourceListActions: () => <button type="button">Permissions</button>,
}));
vi.mock("@/components/list-filters/access-filter", () => ({
  useAccessFilterCategories: () => [],
}));
vi.mock("@/lib/git-credentials.query", () => ({
  useGitCredentials: () => ({ data: [] }),
}));
vi.mock("@/lib/runtime-credentials.query", () => ({
  useFilteredRuntimeCredentials: vi.fn(),
  useDeleteRuntimeCredential: () => ({ mutate: vi.fn(), isPending: false }),
  useDeleteRuntimeCredentialConnection: () => ({
    mutate: vi.fn(),
    isPending: false,
  }),
  useRuntimeCredentialUsage: () => ({ data: undefined, isPending: true }),
}));
// The shared dialogs have their own tests; here it only matters that they open.
vi.mock("@/components/settings/runtime-credential-definition-dialog", () => ({
  RuntimeCredentialDefinitionDialog: () => (
    <div role="dialog" aria-label="Credential" />
  ),
}));
vi.mock("@/components/runtime-credential-connection-dialog", () => ({
  RuntimeCredentialConnectionDialog: () => null,
}));

function definition(overrides: Record<string, unknown>) {
  return {
    id: "c1",
    key: "OPENAI",
    name: "OpenAI key",
    description: "",
    kind: "secret",
    icon: null,
    builtIn: false,
    allowPersonal: true,
    allowOrganization: false,
    personalConfigured: false,
    organizationConfigured: false,
    ...overrides,
  };
}

function setUp(definitions: ReturnType<typeof definition>[]) {
  vi.mocked(useFilteredRuntimeCredentials).mockReturnValue({
    data: definitions,
    isPending: false,
    isLoadingError: false,
    refetch: vi.fn(),
  } as unknown as ReturnType<typeof useFilteredRuntimeCredentials>);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useRouter).mockReturnValue({
    replace: vi.fn(),
    push: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(usePathname).mockReturnValue("/next/settings/credentials");
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useScopedCapabilities).mockReturnValue({
    data: [],
  } as unknown as ReturnType<typeof useScopedCapabilities>);
});

describe("Settings → Credentials", () => {
  it("lists every credential with who provides its value", () => {
    setUp([
      definition({}),
      definition({
        id: "c2",
        key: "ORG",
        name: "Org key",
        allowPersonal: false,
        allowOrganization: true,
      }),
    ]);
    render(<NextCredentialsPage />);

    const personal = screen.getByText("OpenAI key").closest("tr");
    const shared = screen.getByText("Org key").closest("tr");
    expect(personal && within(personal).getByText("Each user")).toBeTruthy();
    expect(shared && within(shared).getByText("Organization")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Permissions" })).toBeVisible();
  });

  it("opens the new-credential dialog from the bar", async () => {
    setUp([]);
    const user = userEvent.setup();
    render(<NextCredentialsPage />);

    expect(screen.getByText("Add your first credential")).toBeVisible();
    await user.click(
      screen.getAllByRole("button", { name: "Add credential" })[0],
    );
    expect(screen.getByRole("dialog", { name: "Credential" })).toBeVisible();
  });
});
