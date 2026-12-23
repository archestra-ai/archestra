import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCredentialsPage } from "@/app/_parts/use-credentials-page";
import {
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { useFilteredRuntimeCredentials } from "@/lib/runtime-credentials.query";
import NextAccountCredentialsPage from "./page";

vi.mock("@/lib/organization.query");

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/app/_parts/use-credentials-page", () => ({
  useCredentialsPage: vi.fn(),
}));
vi.mock("@/components/site-announcement-slot", () => ({
  SiteAnnouncementSlot: () => null,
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
  RuntimeCredentialConnectionDialog: () => (
    <div role="dialog" aria-label="Connect" />
  ),
}));

const replace = vi.fn();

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

function setUp(params: {
  canReadCredentials?: boolean;
  credentialsPage?: "/settings/credentials" | "/account/credentials";
  definitions?: ReturnType<typeof definition>[];
}) {
  vi.mocked(useCredentialsPage).mockReturnValue({
    href: params.credentialsPage ?? "/account/credentials",
  });
  vi.mocked(useHasPermissions).mockReturnValue({
    data: params.canReadCredentials ?? true,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useFilteredRuntimeCredentials).mockReturnValue({
    data: params.definitions ?? [],
    isPending: false,
    isLoadingError: false,
    refetch: vi.fn(),
  } as unknown as ReturnType<typeof useFilteredRuntimeCredentials>);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useRouter).mockReturnValue({ replace } as unknown as ReturnType<
    typeof useRouter
  >);
  vi.mocked(usePathname).mockReturnValue("/next/account/credentials");
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useScopedCapabilities).mockReturnValue({
    data: [],
  } as unknown as ReturnType<typeof useScopedCapabilities>);
});

describe("Personal Settings → Credentials", () => {
  it("lists only the credentials that take a personal value", () => {
    setUp({
      definitions: [
        definition({ personalConfigured: true }),
        definition({
          id: "c2",
          key: "ORG",
          name: "Org only",
          allowPersonal: false,
          allowOrganization: true,
        }),
      ],
    });
    render(<NextAccountCredentialsPage />);

    expect(screen.getByText("OpenAI key")).toBeVisible();
    expect(screen.getByText("Connected")).toBeVisible();
    expect(screen.getByRole("button", { name: "Replace" })).toBeVisible();
    expect(screen.queryByText("Org only")).toBeNull();
  });

  it("offers Connect for a value not yet given", async () => {
    setUp({ definitions: [definition({})] });
    const user = userEvent.setup();
    render(<NextAccountCredentialsPage />);

    await user.click(screen.getByRole("button", { name: "Connect" }));
    expect(screen.getByRole("dialog", { name: "Connect" })).toBeVisible();
  });

  it("starts with Add credential when there are none", async () => {
    setUp({});
    const user = userEvent.setup();
    render(<NextAccountCredentialsPage />);

    expect(screen.getByText("Add your first credential")).toBeVisible();
    await user.click(
      screen.getAllByRole("button", { name: "Add credential" })[0],
    );
    expect(screen.getByRole("dialog", { name: "Credential" })).toBeVisible();
  });

  it("sends a reader without credential:read back to Overview", () => {
    setUp({ canReadCredentials: false });
    render(<NextAccountCredentialsPage />);

    expect(replace).toHaveBeenCalledWith("/next/account");
    expect(screen.queryByText("Add credential")).toBeNull();
  });

  it("sends a reader who uses Settings → Credentials there, keeping the query", () => {
    setUp({ credentialsPage: "/settings/credentials" });
    window.history.replaceState(null, "", "/next/account/credentials?x=1");
    try {
      render(<NextAccountCredentialsPage />);
      expect(replace).toHaveBeenCalledWith("/settings/credentials?x=1");
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });
});
