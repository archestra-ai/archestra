"use client";

import {
  E2eTestId,
  SUBSCRIPTION_CREDENTIAL_KINDS,
  SUBSCRIPTION_CREDENTIALS,
} from "@archestra/shared";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockUseLlmProviderApiKeys = vi.fn();
const mockUseLlmProviderApiKey = vi.fn();
const mockLlmProviderApiKeyForm = vi.fn();
const mockUseAllVirtualApiKeys = vi.fn();
const mockUseOauthClients = vi.fn();
const mockUseMyClaudeCodeAccount = vi.fn();
const mockDeleteApiKey = vi.fn();
const mockUpdateApiKey = vi.fn();
const mockSavePermissions = vi.fn();
const { useDataTableQueryParamsMock, updateQueryParamsMock, setFiltersMock } =
  vi.hoisted(() => ({
    useDataTableQueryParamsMock: vi.fn(),
    updateQueryParamsMock: vi.fn(),
    setFiltersMock: vi.fn(),
  }));

/** What the URL hook hands the page and the table for a given URL. */
function urlState(query = "") {
  return {
    searchParams: new URLSearchParams(query),
    updateQueryParams: updateQueryParamsMock,
    setFilters: setFiltersMock,
    pageIndex: 0,
    pageSize: 10,
    setPagination: vi.fn(),
  };
}

vi.mock("@/app/_parts/use-settings-area-access");
vi.mock("@/components/image", () => ({
  default: ({
    alt,
    ...props
  }: React.ImgHTMLAttributes<HTMLImageElement> & { alt: string }) => (
    <img alt={alt} {...props} />
  ),
}));

vi.mock("@/components/page-layout", () => ({
  PageLayout: ({
    actionButton,
    children,
  }: {
    actionButton?: React.ReactNode;
    children: React.ReactNode;
  }) => (
    <div>
      {actionButton}
      {children}
    </div>
  ),
}));

vi.mock("@/lib/navigation");
vi.mock("sonner");

vi.mock("@/lib/auth/auth.query");

vi.mock("@/lib/llm-provider-api-keys.query", () => ({
  useBulkDeleteLlmProviderApiKeys: () => ({
    mutate: vi.fn(),
    isPending: false,
  }),
  useDeleteLlmProviderApiKey: () => ({
    mutateAsync: mockDeleteApiKey,
    isPending: false,
  }),
  useLlmProviderApiKey: (...args: unknown[]) =>
    mockUseLlmProviderApiKey(...args),
  useLlmProviderApiKeys: (...args: unknown[]) =>
    mockUseLlmProviderApiKeys(...args),
  useUpdateLlmProviderApiKey: () => ({
    mutateAsync: mockUpdateApiKey,
    isPending: false,
  }),
}));

vi.mock("@/lib/claude-code-account.query", () => ({
  useMyClaudeCodeAccount: (...args: unknown[]) =>
    mockUseMyClaudeCodeAccount(...args),
  useMyClaudeCodeSignIn: () => ({
    mutate: vi.fn(),
    reset: vi.fn(),
    isPending: false,
    isError: false,
  }),
  useDisconnectMyClaudeCodeAccount: () => ({
    mutate: vi.fn(),
    isPending: false,
  }),
}));

vi.mock("./_parts/copilot-organization-connect-dialog", () => ({
  CopilotOrganizationConnectDialog: ({
    manage,
  }: {
    manage?: { id: string } | null;
  }) => <div data-testid="copilot-dialog">{manage?.id ?? "connect"}</div>,
}));
vi.mock("@/lib/oauth-clients.query", () => ({
  useOauthClients: (...args: unknown[]) => mockUseOauthClients(...args),
}));

vi.mock("@/lib/organization.query");

vi.mock("@/lib/virtual-api-keys.query", () => ({
  useAllVirtualApiKeys: (...args: unknown[]) =>
    mockUseAllVirtualApiKeys(...args),
}));

vi.mock("@/lib/config/config.query");

vi.mock("@/lib/docs/docs", () => ({
  getFrontendDocsUrl: () => "https://example.com/docs",
}));

vi.mock("@/lib/hooks/use-data-table-query-params", () => ({
  useDataTableQueryParams: () => useDataTableQueryParamsMock(),
}));

vi.mock("@/components/create-llm-provider-api-key-dialog", () => ({
  CreateLlmProviderApiKeyDialog: (props: {
    open: boolean;
    title: string;
    description?: string;
    defaultValues?: unknown;
    allowedProviders?: unknown;
    reconnectKeyId?: string;
    onOpenChange: (open: boolean) => void;
  }) =>
    props.open ? (
      <div data-testid="create-dialog">
        {props.title}
        {props.description}
        {JSON.stringify(props.defaultValues)}
        {JSON.stringify(props.allowedProviders)}
        <span>{props.reconnectKeyId}</span>
        <button type="button" onClick={() => props.onOpenChange(false)}>
          Cancel
        </button>
      </div>
    ) : null,
}));

vi.mock("@/components/delete-confirm-dialog", () => ({
  DeleteConfirmDialog: ({
    open,
    description,
    onConfirm,
    confirmDisabled,
  }: {
    open: boolean;
    description?: React.ReactNode;
    onConfirm: () => void;
    confirmDisabled?: boolean;
  }) =>
    open ? (
      <div data-testid="delete-dialog">
        {description}
        <button type="button" disabled={confirmDisabled} onClick={onConfirm}>
          Confirm delete
        </button>
      </div>
    ) : null,
}));

vi.mock("@/components/external-docs-link", () => ({
  ExternalDocsLink: ({ children }: { children: React.ReactNode }) => (
    <a href="https://example.com/docs">{children}</a>
  ),
}));

vi.mock("@/components/form-dialog", () => ({
  FormDialog: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("@/components/llm-provider-api-key-form", () => ({
  LLM_PROVIDER_API_KEY_PLACEHOLDER: "__placeholder__",
  LlmProviderApiKeyForm: (props: unknown) => {
    mockLlmProviderApiKeyForm(props);
    return null;
  },
  deserializeExtraHeaders: () => [],
  serializeExtraHeaders: () => null,
  PROVIDER_CONFIG: {
    anthropic: { icon: "/anthropic.svg", name: "Anthropic" },
    gemini: { icon: "/gemini.svg", name: "Gemini" },
    "github-copilot": {
      icon: "/github-copilot.png",
      name: "GitHub Copilot",
    },
    "microsoft-365-copilot": {
      icon: "/microsoft-365-copilot.png",
      name: "Microsoft 365 Copilot",
    },
    openai: { icon: "/openai.svg", name: "OpenAI" },
    xai: { icon: "/icons/xai.png", name: "xAI" },
  },
}));

vi.mock("@/components/llm-provider-select-items", () => ({
  LlmProviderSelectItems: () => null,
}));

vi.mock("@/components/search-input", () => ({
  SearchInput: () => null,
}));

vi.mock("@/components/table-row-actions", () => ({
  TableRowActions: ({
    actions,
    itemName,
  }: {
    actions: Array<{ label: string; onClick?: () => void }>;
    itemName?: string;
  }) => (
    <>
      {actions.map((action) => (
        <button
          key={action.label}
          type="button"
          onClick={action.onClick}
          aria-label={`${action.label} ${itemName ?? ""}`.trim()}
        />
      ))}
    </>
  ),
}));

vi.mock("@/components/ui/data-table", () => ({
  DataTable: ({
    isLoading,
    data,
    columns,
  }: {
    isLoading: boolean;
    data: Array<{ id: string; name: string }>;
    columns: Array<{
      id?: string;
      accessorKey?: string;
      cell?: (context: { row: { original: unknown } }) => React.ReactNode;
    }>;
  }) => {
    const select = columns.find((column) => column.id === "select");
    const actions = columns.find((column) => column.id === "actions");
    // The Access cell is rendered too: it is the only column besides actions
    // whose contents are asserted, and dropping it would let a blank
    // ownership cell pass unnoticed.
    const access = columns.find((column) => column.accessorKey === "scope");
    const provider = columns.find(
      (column) => column.accessorKey === "provider",
    );
    return (
      <div data-loading={isLoading}>
        {data.map((row) => (
          <div key={row.id} data-testid={`provider-key-row-${row.id}`}>
            <span>{row.name}</span>
            {select?.cell?.({
              row: {
                id: row.id,
                original: row,
                getIsSelected: () => false,
                toggleSelected: vi.fn(),
              },
              table: {},
            } as never)}
            {provider?.cell?.({ row: { original: row } })}
            {access?.cell?.({ row: { original: row } })}
            {actions?.cell?.({ row: { original: row } })}
          </div>
        ))}
      </div>
    );
  },
}));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DialogContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DialogTitle: ({ children }: { children: React.ReactNode }) => (
    <h2>{children}</h2>
  ),
  DialogDescription: ({ children }: { children: React.ReactNode }) => (
    <p>{children}</p>
  ),
  DialogHeader: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DialogBody: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DialogForm: ({
    children,
    onSubmit,
  }: {
    children: React.ReactNode;
    onSubmit?: React.FormEventHandler<HTMLFormElement>;
  }) => <form onSubmit={onSubmit}>{children}</form>,
  DialogStickyFooter: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("@/components/resource-access-section", async () => {
  const { useEffect } = await import("react");
  return {
    // Registers its save with the dialog, as the real section does, so a
    // test can see whether the dialog's Save commits the access edits.
    ResourceAccessSection: ({
      registerSave,
    }: {
      registerSave?: (save: (() => Promise<void>) | null) => void;
    }) => {
      useEffect(() => {
        registerSave?.(mockSavePermissions);
        return () => registerSave?.(null);
      }, [registerSave]);
      return null;
    },
  };
});

vi.mock("@/components/ui/permission-button", () => ({
  // `permissions`/`tooltip` are the component's own; everything else (notably
  // aria-label, which names an icon-only button) belongs on the button.
  PermissionButton: ({
    children,
    permissions: _permissions,
    tooltip: _tooltip,
    noPermissionHandle: _noPermissionHandle,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
    permissions?: unknown;
    tooltip?: string;
    noPermissionHandle?: string;
  }) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
}));

vi.mock("@/components/ui/select", () => ({
  Select: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  SelectContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  SelectItem: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  SelectTrigger: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  SelectValue: () => null,
}));
vi.mock("@/lib/entity-labels.query");

import { toast } from "sonner";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import ApiKeysPage from "./page";

describe("ApiKeysPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useSession).mockReturnValue({
      data: { user: { id: "viewer" } },
    } as ReturnType<typeof useSession>);
    useDataTableQueryParamsMock.mockReturnValue(urlState());
    vi.mocked(usePathname).mockReturnValue("/llm/model-providers");
    vi.mocked(useRouter).mockReturnValue({
      replace: vi.fn(),
    } as unknown as ReturnType<typeof useRouter>);
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
    );
    vi.mocked(useOrganization).mockReturnValue({
      data: null,
    } as unknown as ReturnType<typeof useOrganization>);
    vi.mocked(useFeature).mockReturnValue(
      false as unknown as ReturnType<typeof useFeature>,
    );
    mockUseLlmProviderApiKeys.mockReturnValue({
      data: [],
      isPending: false,
    });
    mockUseLlmProviderApiKey.mockReturnValue({
      data: null,
    });
    mockUseAllVirtualApiKeys.mockReturnValue({
      data: { data: [], pagination: { total: 0 } },
      isPending: false,
    });
    mockUseOauthClients.mockReturnValue({
      data: { data: [], pagination: { total: 0 } },
      isPending: false,
    });
    mockUseMyClaudeCodeAccount.mockReturnValue({
      data: { state: "disconnected" },
      isPending: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    });
  });

  it("says so and cleans the address when a link names a key that does not exist", async () => {
    // `?edit=<id>` of a key deleted since the link was made used to open the
    // page with no dialog, no message, and the id left in the address.
    const replace = vi.fn();
    vi.mocked(useRouter).mockReturnValue({
      replace,
    } as unknown as ReturnType<typeof useRouter>);
    const params = new URLSearchParams("edit=deleted-key&provider=openai");
    useDataTableQueryParamsMock.mockReturnValue({
      searchParams: params,
      updateQueryParams: updateQueryParamsMock,
    });
    vi.mocked(useSearchParams).mockReturnValue(
      params as unknown as ReturnType<typeof useSearchParams>,
    );
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    // The lookup has answered: there is no such key.
    mockUseLlmProviderApiKey.mockReturnValue({ data: null, isSuccess: true });

    render(<ApiKeysPage />);

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "This API key does not exist or is not shared with you",
      ),
    );
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith(
      "/llm/model-providers?provider=openai",
      { scroll: false },
    );
  });

  it.each([
    ["is still being looked up", { isFetched: false, isSuccess: false }],
    // A server error or a lost connection says nothing about the key.
    [
      "could not be looked up",
      { isFetched: true, isSuccess: false, isError: true },
    ],
  ])("keeps the edit link while its key %s", (_case, lookup) => {
    const replace = vi.fn();
    vi.mocked(useRouter).mockReturnValue({
      replace,
    } as unknown as ReturnType<typeof useRouter>);
    const params = new URLSearchParams("edit=some-key");
    useDataTableQueryParamsMock.mockReturnValue({
      searchParams: params,
      updateQueryParams: updateQueryParamsMock,
    });
    vi.mocked(useSearchParams).mockReturnValue(
      params as unknown as ReturnType<typeof useSearchParams>,
    );
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    mockUseLlmProviderApiKey.mockReturnValue({ data: undefined, ...lookup });

    render(<ApiKeysPage />);

    if ("isError" in lookup && lookup.isError) {
      expect(toast.error).toHaveBeenCalledWith(
        "Could not load this API key. Refresh the page to try again.",
      );
    } else {
      expect(toast.error).not.toHaveBeenCalled();
    }
    expect(replace).not.toHaveBeenCalled();
  });

  it("opens a subscription sign-in linked from an Agent catalog flow", async () => {
    useDataTableQueryParamsMock.mockReturnValue(urlState("connect=chatgpt"));
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);

    render(<ApiKeysPage />);

    await waitFor(() =>
      expect(updateQueryParamsMock).toHaveBeenCalledWith({ connect: null }),
    );
    expect(await screen.findByTestId("create-dialog")).toHaveTextContent(
      "Sign in with ChatGPT",
    );
  });

  it.each(SUBSCRIPTION_CREDENTIAL_KINDS)(
    "opens the %s recovery flow for the current user only",
    async (kind) => {
      const { provider, displayName } = SUBSCRIPTION_CREDENTIALS[kind];
      vi.mocked(useHasPermissions).mockReturnValue({
        data: true,
        isPending: false,
      } as ReturnType<typeof useHasPermissions>);
      vi.mocked(useSession).mockReturnValue({
        data: { user: { id: "viewer" } },
      } as ReturnType<typeof useSession>);
      mockUseLlmProviderApiKeys.mockReturnValue({
        data: [
          {
            id: "other-key",
            provider,
            scope: "personal",
            userId: "other",
            subscriptionKind: kind,
          },
          {
            id: "own-key",
            provider,
            scope: "personal",
            userId: "viewer",
            subscriptionKind: kind,
          },
        ],
        isPending: false,
      });
      useDataTableQueryParamsMock.mockReturnValue(
        urlState(`reconnect=${kind}&search=kept`),
      );
      const { rerender } = render(<ApiKeysPage />);
      expect(await screen.findByTestId("create-dialog")).toHaveTextContent(
        `Reconnect ${displayName}`,
      );
      expect(screen.getByTestId("create-dialog")).toHaveTextContent("own-key");
      expect(screen.getByTestId("create-dialog")).not.toHaveTextContent(
        "other-key",
      );
      fireEvent.click(
        within(screen.getByTestId("create-dialog")).getByRole("button", {
          name: "Cancel",
        }),
      );
      expect(screen.queryByTestId("create-dialog")).not.toBeInTheDocument();
      expect(vi.mocked(useRouter)().replace).toHaveBeenCalledWith(
        "/llm/model-providers?search=kept",
        { scroll: false },
      );
      rerender(<ApiKeysPage />);
      expect(screen.queryByTestId("create-dialog")).not.toBeInTheDocument();
    },
  );

  it("ignores unknown recovery kinds and opens self-service sign-in without key-read permission", async () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: false,
      isPending: false,
    } as ReturnType<typeof useHasPermissions>);
    useDataTableQueryParamsMock.mockReturnValue(urlState("reconnect=unknown"));
    const { rerender } = render(<ApiKeysPage />);
    expect(screen.queryByTestId("create-dialog")).not.toBeInTheDocument();
    useDataTableQueryParamsMock.mockReturnValue(urlState("reconnect=chatgpt"));
    rerender(<ApiKeysPage />);
    expect(await screen.findByTestId("create-dialog")).toHaveTextContent(
      "Sign in with ChatGPT",
    );
    useDataTableQueryParamsMock.mockReturnValue(urlState());
    rerender(<ApiKeysPage />);
    expect(screen.queryByTestId("create-dialog")).not.toBeInTheDocument();
    useDataTableQueryParamsMock.mockReturnValue(urlState("reconnect=chatgpt"));
    rerender(<ApiKeysPage />);
    expect(await screen.findByTestId("create-dialog")).toHaveTextContent(
      "Sign in with ChatGPT",
    );
  });

  it("opens an organization-wide key for the provider a link names", async () => {
    useDataTableQueryParamsMock.mockReturnValue(
      urlState("create=jev&access=organization"),
    );
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);

    render(<ApiKeysPage />);

    expect(await screen.findByTestId("create-dialog")).toHaveTextContent(
      JSON.stringify({
        provider: "jev",
        initialGrants: [
          {
            subject: { type: "organization", id: "*" },
            actions: ["read", "use"],
            name: "Everyone in the organization",
          },
        ],
      }),
    );
  });

  it.each(["create=xai", "reconnect=x-premium"])(
    "does not open a hidden provider from %s",
    (query) => {
      vi.mocked(useHasPermissions).mockReturnValue({
        data: true,
        isPending: false,
      } as ReturnType<typeof useHasPermissions>);
      vi.mocked(useOrganization).mockReturnValue({
        data: { modelProviderOverrides: { xai: { hidden: true } } },
      } as unknown as ReturnType<typeof useOrganization>);
      useDataTableQueryParamsMock.mockReturnValue(urlState(query));
      render(<ApiKeysPage />);
      expect(screen.queryByTestId("create-dialog")).not.toBeInTheDocument();
    },
  );

  it("still offers subscriptions to a member who cannot read keys", () => {
    // Their key query never runs, so the cards must state the offer rather than
    // sit in a skeleton waiting on a query that will never resolve.
    vi.mocked(useHasPermissions).mockReturnValue({
      data: false,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    mockUseLlmProviderApiKeys.mockReturnValue({ data: [], isPending: true });

    render(<ApiKeysPage />);

    expect(personalCards().getAllByText("Connect")).toHaveLength(4);
  });

  it("clears an active label filter with the other table filters", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    useDataTableQueryParamsMock.mockReturnValue(
      urlState("search=claude&provider=anthropic&labels=stage%3Aproduction"),
    );

    render(<ApiKeysPage />);
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));

    // Through the filter writer, which also returns to the first page.
    expect(setFiltersMock).toHaveBeenCalledWith({
      search: null,
      provider: null,
      labels: null,
      access: null,
      sharedWith: null,
      owner: null,
    });
  });

  it("lets a default member open personal API-key creation", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: false,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);

    render(<ApiKeysPage />);
    fireEvent.click(screen.getByTestId("add-chat-api-key-button"));

    expect(screen.getByTestId("create-dialog")).toHaveTextContent(
      "Add API key",
    );
  });

  it("offers every registry subscription as a card above the table", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);

    render(<ApiKeysPage />);

    const cards = screen.getByTestId("subscription-provider-cards");
    expect(cards).toHaveTextContent("ChatGPT");
    expect(cards).toHaveTextContent("GitHub Copilot");
    expect(cards).toHaveTextContent("Microsoft 365 Copilot");
    expect(cards).toHaveTextContent("SuperGrok");
    expect(personalCards().getAllByText("Connect")).toHaveLength(4);
    expect(personalCards().getAllByText("Not connected")).toHaveLength(4);
  });

  it("hides a subscription whose provider the organization turned off", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useOrganization).mockReturnValue({
      data: { modelProviderOverrides: { xai: { hidden: true } } },
    } as unknown as ReturnType<typeof useOrganization>);

    render(<ApiKeysPage />);

    expect(
      screen.getByTestId("subscription-provider-cards"),
    ).not.toHaveTextContent("SuperGrok");
    expect(personalCards().getAllByText("Connect")).toHaveLength(3);
  });

  it("drops only ChatGPT when its personal subscription is off, and names a renamed subscription", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useOrganization).mockReturnValue({
      data: {
        modelProviderOverrides: {
          openai: { plans: { personal: { hidden: true } } },
          xai: { plans: { personal: { displayName: "Company Grok" } } },
        },
      },
    } as unknown as ReturnType<typeof useOrganization>);

    render(<ApiKeysPage />);

    expect(personalCards().queryByText("ChatGPT")).toBeNull();
    expect(personalCards().getByText("Company Grok")).toBeInTheDocument();
    expect(personalCards().queryByText("SuperGrok")).toBeNull();
    expect(personalCards().getAllByText("Connect")).toHaveLength(3);
  });

  it("keeps a ChatGPT sign-in in the table once ChatGPT is off", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useOrganization).mockReturnValue({
      data: {
        modelProviderOverrides: {
          openai: { plans: { personal: { hidden: true } } },
        },
      },
    } as unknown as ReturnType<typeof useOrganization>);
    mockUseLlmProviderApiKeys.mockReturnValue({
      data: [
        {
          id: "chatgpt-key",
          name: "My ChatGPT",
          provider: "openai",
          scope: "personal",
          subscriptionKind: "chatgpt",
        },
        {
          id: "openai-api-key",
          name: "Team OpenAI",
          provider: "openai",
          scope: "org",
          subscriptionKind: null,
        },
      ],
      isPending: false,
    });

    render(<ApiKeysPage />);

    // No card stands for it now, so the table keeps it deletable.
    expect(screen.getByText("My ChatGPT")).toBeInTheDocument();
    expect(personalCards().queryByText("My ChatGPT")).toBeNull();
    expect(screen.getByText("Team OpenAI")).toBeInTheDocument();
  });

  it("offers no enterprise plan when the organization turned GitHub Copilot off", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useOrganization).mockReturnValue({
      data: { modelProviderOverrides: { "github-copilot": { hidden: true } } },
    } as unknown as ReturnType<typeof useOrganization>);

    render(<ApiKeysPage />);

    expect(screen.queryByText("Enterprise plans")).toBeNull();
  });

  it("drops only the personal GitHub Copilot card when personal subscriptions are off", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useOrganization).mockReturnValue({
      data: {
        modelProviderOverrides: {
          "github-copilot": { plans: { personal: { hidden: true } } },
        },
      },
    } as unknown as ReturnType<typeof useOrganization>);

    render(<ApiKeysPage />);

    expect(personalCards().queryByText("GitHub Copilot")).toBeNull();
    expect(personalCards().getAllByText("Connect")).toHaveLength(3);
    expect(screen.getByText("Enterprise plans")).toBeInTheDocument();
  });

  it("drops only the enterprise plans when they are off, keeping the personal card", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useOrganization).mockReturnValue({
      data: {
        modelProviderOverrides: {
          "github-copilot": { plans: { enterprise: { hidden: true } } },
        },
      },
    } as unknown as ReturnType<typeof useOrganization>);

    render(<ApiKeysPage />);

    expect(screen.queryByText("Enterprise plans")).toBeNull();
    expect(personalCards().getByText("GitHub Copilot")).toBeInTheDocument();
  });

  it("moves a connected enterprise plan into the table once enterprise plans are off", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useOrganization).mockReturnValue({
      data: {
        modelProviderOverrides: {
          "github-copilot": { plans: { enterprise: { hidden: true } } },
        },
      },
    } as unknown as ReturnType<typeof useOrganization>);
    mockUseLlmProviderApiKeys.mockReturnValue({
      data: [
        {
          id: "copilot-plan-key",
          name: "Org Copilot plan",
          provider: "github-copilot",
          scope: "org",
          isGithubAppKey: true,
        },
      ],
      isPending: false,
    });

    render(<ApiKeysPage />);

    // No card stands for it now, so the table keeps it deletable.
    expect(screen.getByText("Org Copilot plan")).toBeInTheDocument();
  });

  it("keeps a turned-off provider's connected subscription key in the table", () => {
    // The card is withdrawn with the provider, so the key it stood for has to
    // fall back to a table row — otherwise an admin can no longer see or
    // delete a credential that still exists.
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useOrganization).mockReturnValue({
      data: { modelProviderOverrides: { xai: { hidden: true } } },
    } as unknown as ReturnType<typeof useOrganization>);
    mockUseLlmProviderApiKeys.mockReturnValue({
      data: [
        {
          id: "x-premium-key",
          name: "My SuperGrok",
          provider: "xai",
          scope: "personal",
          subscriptionKind: "x-premium",
        },
      ],
      isPending: false,
    });

    render(<ApiKeysPage />);

    expect(screen.getByText("My SuperGrok")).toBeInTheDocument();
  });

  it("keeps system keys out of bulk selection", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    mockUseLlmProviderApiKeys.mockReturnValue({
      data: [
        {
          id: "system-gemini",
          name: "System Gemini",
          provider: "gemini",
          scope: "org",
          isSystem: true,
          isPrimary: false,
        },
      ],
      isPending: false,
    });

    render(<ApiKeysPage />);

    expect(
      screen.getByRole("checkbox", { name: "Select System Gemini" }),
    ).toBeDisabled();
    // Subscriptions are cards now, so they never reach the table's selection.
    expect(
      screen.queryByRole("checkbox", { name: "Select ChatGPT" }),
    ).not.toBeInTheDocument();
  });

  it("represents a connected subscription once and removes its connect action", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    const chatGptCredential = {
      id: "chatgpt-key",
      name: "Existing ChatGPT credential",
      provider: "openai",
      scope: "personal",
      subscriptionKind: "chatgpt",
    };
    mockUseLlmProviderApiKeys.mockReturnValue({
      data: [chatGptCredential],
      isPending: false,
    });

    render(<ApiKeysPage />);

    expect(screen.getAllByText("ChatGPT")).toHaveLength(1);
    expect(
      screen.queryByText("Existing ChatGPT credential"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Connected")).toBeInTheDocument();
    expect(personalCards().getAllByText("Connect")).toHaveLength(3);
    expect(
      screen.getByRole("button", { name: "Disconnect" }),
    ).toBeInTheDocument();
  });

  it("shows an organization subscription as a card managed in the connect wizard, with the shared Disconnect dialog", async () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    const appKey = {
      id: "copilot-app-key",
      name: "GitHub Copilot (my-org)",
      provider: "github-copilot",
      scope: "org",
      userId: null,
      secretId: "secret-1",
      isGithubAppKey: true,
      githubOrganization: "my-org",
      requiresReauthentication: false,
    };
    mockUseLlmProviderApiKeys.mockReturnValue({
      data: [appKey],
      isPending: false,
    });

    render(<ApiKeysPage />);

    expect(
      screen.getByText(
        "Your organization's Copilot plan is linked through a GitHub App. Usage is billed to my-org.",
      ),
    ).toBeInTheDocument();
    // Not a table row, and no extra header action.
    expect(
      screen.queryByText("GitHub Copilot (my-org)"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Connect another/ }),
    ).not.toBeInTheDocument();

    // Manage opens the wizard that connected the plan, on this key, not the
    // generic key editor.
    fireEvent.click(screen.getByRole("button", { name: "Manage" }));
    expect(await screen.findByTestId("copilot-dialog")).toHaveTextContent(
      "copilot-app-key",
    );
    expect(mockLlmProviderApiKeyForm).not.toHaveBeenCalledWith(
      expect.objectContaining({
        existingKey: expect.objectContaining({ id: "copilot-app-key" }),
      }),
    );

    const disconnects = screen.getAllByRole("button", { name: "Disconnect" });
    fireEvent.click(disconnects[disconnects.length - 1]);
    expect(await screen.findByTestId("delete-dialog")).toHaveTextContent(
      "The GitHub App stays installed on my-org. Uninstall it on GitHub if you no longer need it.",
    );
  });

  it("does not classify an ordinary key from the mutable X Premium display name", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    mockUseLlmProviderApiKeys.mockReturnValue({
      data: [
        {
          id: "x-premium-key",
          name: "SuperGrok",
          provider: "xai",
          scope: "personal",
        },
      ],
      isPending: false,
    });

    render(<ApiKeysPage />);

    // The subscription card remains unconnected and the same-named ordinary key
    // remains its own credential row.
    expect(screen.getAllByText("SuperGrok")).toHaveLength(2);
    expect(personalCards().getAllByText("Connect")).toHaveLength(4);
  });

  it("reopens a SuperGrok key from the edit URL param in subscription mode", async () => {
    // The reviewer-reported F5 case: ?edit=<id> resolves the key through the
    // single-key endpoint, which must carry subscriptionKind so the dialog
    // reopens on the subscription auth mode, not the API-key tab.
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("edit=x-premium-key") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    mockUseLlmProviderApiKey.mockReturnValue({
      data: {
        id: "x-premium-key",
        name: "SuperGrok",
        provider: "xai",
        scope: "personal",
        secretId: "secret-1",
        subscriptionKind: "x-premium",
        baseUrl: null,
        inferenceBaseUrl: null,
        extraHeaders: null,
        teamId: null,
        isPrimary: false,
      },
    });

    render(<ApiKeysPage />);

    await waitFor(() => {
      expect(mockLlmProviderApiKeyForm).toHaveBeenCalled();
    });
    const formProps = mockLlmProviderApiKeyForm.mock.lastCall?.[0] as {
      existingKey: { subscriptionKind?: string | null };
      form: { getValues: (name: string) => unknown };
    };
    expect(formProps.existingKey.subscriptionKind).toBe("x-premium");
    await waitFor(() => {
      expect(formProps.form.getValues("authMethod")).toBe("subscription");
    });
  });

  it("saves the provider's name when the name of a key is cleared, as creating one does", async () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("edit=lab-key") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    mockUseLlmProviderApiKey.mockReturnValue({
      data: {
        id: "lab-key",
        name: "Lab server",
        provider: "openai",
        scope: "org",
        secretId: "secret-1",
        subscriptionKind: null,
        baseUrl: null,
        inferenceBaseUrl: null,
        extraHeaders: null,
        teamId: null,
        userId: null,
        isPrimary: false,
      },
    });
    mockUpdateApiKey.mockResolvedValue({});

    render(<ApiKeysPage />);

    await waitFor(() => {
      expect(mockLlmProviderApiKeyForm).toHaveBeenCalled();
    });
    const lastCallArgs = mockLlmProviderApiKeyForm.mock.lastCall?.[0] as
      | {
          form: {
            getValues: (name: string) => unknown;
            setValue: (name: string, value: string) => void;
          };
        }
      | undefined;
    expect(lastCallArgs).toBeDefined();
    const { form } = lastCallArgs!;
    await waitFor(() => expect(form.getValues("name")).toBe("Lab server"));
    form.setValue("name", "   ");
    fireEvent.click(screen.getByRole("button", { name: "Test & save" }));

    await waitFor(() => expect(mockUpdateApiKey).toHaveBeenCalledTimes(1));
    expect(mockUpdateApiKey.mock.calls[0][0]).toMatchObject({
      id: "lab-key",
      data: { name: "OpenAI" },
    });
  });

  it("edits who can reach a system key without touching its credentials", async () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("edit=system-gemini") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    mockUseLlmProviderApiKey.mockReturnValue({
      data: {
        id: "system-gemini",
        name: "System Gemini",
        provider: "gemini",
        scope: "org",
        isSystem: true,
        secretId: null,
        baseUrl: null,
        inferenceBaseUrl: null,
        extraHeaders: null,
        teamId: null,
        userId: null,
        isPrimary: false,
      },
    });
    mockSavePermissions.mockResolvedValue(undefined);

    render(<ApiKeysPage />);

    expect(
      await screen.findByText("Configured through environment variables"),
    ).toBeInTheDocument();
    expect(mockLlmProviderApiKeyForm).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(mockSavePermissions).toHaveBeenCalledTimes(1);
    });
    expect(mockUpdateApiKey).not.toHaveBeenCalled();
  });

  it("points both 'View all' links at the credentials of the key being deleted", async () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    mockUseLlmProviderApiKeys.mockReturnValue({
      data: [
        {
          id: "provider-key-1",
          name: "Shared Anthropic credential",
          provider: "anthropic",
          scope: "org",
        },
      ],
      isPending: false,
    });
    mockUseAllVirtualApiKeys.mockReturnValue({
      data: {
        data: [
          {
            id: "vk-1",
            name: "Payments service",
            tokenStart: "arch_abc",
            includeFutureProviders: false,
            providerApiKeys: [
              {
                provider: "anthropic",
                providerApiKeyId: "provider-key-1",
                providerApiKeyName: "Shared Anthropic credential",
              },
            ],
          },
        ],
        pagination: { total: 1 },
      },
      isPending: false,
    });
    mockUseOauthClients.mockReturnValue({
      data: {
        data: [
          {
            id: "oc-1",
            name: "Nimbus Portal",
            clientId: "llm_oauth_1",
            includeFutureProviders: false,
            providerApiKeys: [
              {
                provider: "anthropic",
                providerApiKeyId: "provider-key-1",
                providerApiKeyName: "Shared Anthropic credential",
              },
            ],
          },
          {
            // Follows current and future providers, so the backend keeps it
            // and the dialog must not list it.
            id: "oc-2",
            name: "Everything Gateway",
            clientId: "llm_oauth_2",
            includeFutureProviders: true,
            providerApiKeys: [
              {
                provider: "anthropic",
                providerApiKeyId: "provider-key-1",
                providerApiKeyName: "Shared Anthropic credential",
              },
            ],
          },
        ],
        pagination: { total: 2 },
      },
      isPending: false,
    });

    render(<ApiKeysPage />);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Delete Shared Anthropic credential",
      }),
    );

    // The whole point of these links: land on a table already narrowed to the
    // credentials that go with this delete, not on the full list.
    await waitFor(() => {
      expect(screen.getByTestId("delete-dialog")).toBeInTheDocument();
    });
    const links = screen.getAllByRole("link", { name: "View all" });
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/llm/proxy/virtual-keys?providerApiKeyId=provider-key-1",
      "/settings/oauth-clients?type=llm&providerApiKeyId=provider-key-1",
    ]);
    const dialog = screen.getByTestId("delete-dialog");
    expect(dialog).toHaveTextContent(
      'Delete "Shared Anthropic credential"? This cannot be undone. The virtual key and OAuth client below will be deleted too.',
    );
    expect(dialog).toHaveTextContent("Payments service");
    expect(dialog).toHaveTextContent("Nimbus Portal");
    expect(dialog).not.toHaveTextContent("Everything Gateway");
    expect(
      screen.getByRole("button", { name: "Confirm delete" }),
    ).toBeEnabled();
  });

  it("lets a key that virtual keys use be deleted after stating the consequence", async () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    mockUseLlmProviderApiKeys.mockReturnValue({
      data: [
        {
          id: "provider-key-1",
          name: "Shared Anthropic credential",
          provider: "anthropic",
          scope: "org",
        },
      ],
      isPending: false,
    });
    mockUseAllVirtualApiKeys.mockReturnValue({
      data: {
        // Four keys map only this provider key; three also map an OpenAI key.
        data: Array.from({ length: 7 }, (_, index) => ({
          id: `vk-${index}`,
          name: `Service ${index}`,
          tokenStart: "arch_abc",
          includeFutureProviders: false,
          providerApiKeys: [
            {
              provider: "anthropic",
              providerApiKeyId: "provider-key-1",
              providerApiKeyName: "Shared Anthropic credential",
            },
            ...(index < 4
              ? []
              : [
                  {
                    provider: "openai",
                    providerApiKeyId: "provider-key-2",
                    providerApiKeyName: "Backup OpenAI key",
                  },
                ]),
          ],
        })),
        pagination: { total: 7 },
      },
      isPending: false,
    });
    mockDeleteApiKey.mockResolvedValue({ success: true });

    render(<ApiKeysPage />);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Delete Shared Anthropic credential",
      }),
    );

    const dialog = await screen.findByTestId("delete-dialog");
    expect(dialog).toHaveTextContent(
      'Delete "Shared Anthropic credential"? This cannot be undone. The 4 virtual keys below will be deleted too.',
    );
    expect(screen.getByText("Service 3")).toBeInTheDocument();
    expect(screen.queryByText("Service 4")).not.toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "View all" }).getAttribute("href"),
    ).toBe("/llm/proxy/virtual-keys?providerApiKeyId=provider-key-1");

    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(() => {
      expect(screen.queryByTestId("delete-dialog")).not.toBeInTheDocument();
    });
    expect(mockDeleteApiKey).toHaveBeenCalledTimes(1);
    expect(mockDeleteApiKey).toHaveBeenCalledWith({
      id: "provider-key-1",
      kind: "key",
    });
  });

  it("opens Connect with provider-specific subscription defaults", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    render(<ApiKeysPage />);

    fireEvent.click(screen.getAllByText("Connect")[0]);

    expect(screen.getByTestId("create-dialog")).toHaveTextContent(
      "Sign in with ChatGPT",
    );
    expect(screen.getByTestId("create-dialog")).toHaveTextContent(
      '"authMethod":"subscription"',
    );
    expect(screen.getByTestId("create-dialog")).toHaveTextContent('["openai"]');
  });

  it("uses the registry's Grok-specific connect copy", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    render(<ApiKeysPage />);

    fireEvent.click(
      within(
        screen.getByTestId(`${E2eTestId.SubscriptionProviderCard}-x-premium`),
      ).getByRole("button", { name: "Connect" }),
    );

    expect(screen.getByTestId("create-dialog")).toHaveTextContent(
      "Sign in with Grok",
    );
    expect(screen.getByTestId("create-dialog")).toHaveTextContent(
      "Connect your SuperGrok subscription",
    );
  });

  it("includes a Claude Code card in Personal subscriptions when Agent Runtime is enabled", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useFeature).mockImplementation(
      (feature) => (feature === "agentRuntime") as never,
    );

    render(<ApiKeysPage />);

    const cardOrder = Array.from(
      screen
        .getByTestId(E2eTestId.SubscriptionProviderCards)
        .querySelectorAll('[data-testid^="subscription-provider-card-"]'),
    ).map((el) => el.getAttribute("data-testid"));
    expect(cardOrder).toEqual([
      `${E2eTestId.SubscriptionProviderCard}-claude-code`,
      `${E2eTestId.SubscriptionProviderCard}-chatgpt`,
      `${E2eTestId.SubscriptionProviderCard}-github-copilot`,
      `${E2eTestId.SubscriptionProviderCard}-x-premium`,
      `${E2eTestId.SubscriptionProviderCard}-microsoft-365-copilot`,
    ]);
    const claudeCard = within(
      screen.getByTestId(`${E2eTestId.SubscriptionProviderCard}-claude-code`),
    );
    expect(claudeCard.getByText("Claude Code")).toBeInTheDocument();
    expect(claudeCard.getByRole("button", { name: "Connect" })).toBeVisible();
    expect(personalCards().getAllByText("Connect")).toHaveLength(5);
  });

  it("keeps Personal subscriptions visible for Claude Code even when every other subscription provider is hidden", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useFeature).mockImplementation(
      (feature) => (feature === "agentRuntime") as never,
    );
    vi.mocked(useOrganization).mockReturnValue({
      data: {
        modelProviderOverrides: {
          openai: { hidden: true },
          "github-copilot": { hidden: true },
          "microsoft-365-copilot": { hidden: true },
          xai: { hidden: true },
        },
      },
    } as unknown as ReturnType<typeof useOrganization>);

    render(<ApiKeysPage />);

    expect(personalCards().getByText("Claude Code")).toBeInTheDocument();
    expect(personalCards().getAllByText("Connect")).toHaveLength(1);
  });

  it("hides an unconnected Claude Code card when Anthropic is turned off", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useFeature).mockImplementation(
      (feature) => (feature === "agentRuntime") as never,
    );
    vi.mocked(useOrganization).mockReturnValue({
      data: { modelProviderOverrides: { anthropic: { hidden: true } } },
    } as unknown as ReturnType<typeof useOrganization>);

    render(<ApiKeysPage />);

    expect(personalCards().queryByText("Claude Code")).toBeNull();
    expect(personalCards().getAllByText("Connect")).toHaveLength(4);
  });

  it("hides an unconnected Claude Code card when only Claude Code is turned off, keeping Anthropic API keys", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useFeature).mockImplementation(
      (feature) => (feature === "agentRuntime") as never,
    );
    vi.mocked(useOrganization).mockReturnValue({
      data: {
        modelProviderOverrides: {
          anthropic: { plans: { personal: { hidden: true } } },
        },
      },
    } as unknown as ReturnType<typeof useOrganization>);

    render(<ApiKeysPage />);

    expect(personalCards().queryByText("Claude Code")).toBeNull();
  });

  it("badges a listed Anthropic OAuth key as turned off when only Claude Code is off", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useOrganization).mockReturnValue({
      data: {
        modelProviderOverrides: {
          anthropic: { plans: { personal: { hidden: true } } },
        },
      },
    } as unknown as ReturnType<typeof useOrganization>);
    mockUseLlmProviderApiKeys.mockReturnValue({
      data: [
        {
          id: "anthropic-oauth-key",
          name: "My Claude OAuth Key",
          provider: "anthropic",
          plan: "personal",
          subscriptionKind: null,
          scope: "personal",
        },
        {
          id: "anthropic-api-key",
          name: "Company Anthropic Key",
          provider: "anthropic",
          plan: "apiKey",
          subscriptionKind: null,
          scope: "org",
        },
      ],
      isPending: false,
    });

    render(<ApiKeysPage />);

    const oauthRow = screen.getByTestId("provider-key-row-anthropic-oauth-key");
    const apiRow = screen.getByTestId("provider-key-row-anthropic-api-key");
    expect(within(oauthRow).getByText("Turned off")).toBeInTheDocument();
    expect(within(apiRow).queryByText("Turned off")).not.toBeInTheDocument();
  });

  it("keeps a connected Claude Code subscription disconnectable without provider-key read permission while hiding provider API keys", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: false,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useFeature).mockImplementation(
      (feature) => (feature === "agentRuntime") as never,
    );
    vi.mocked(useOrganization).mockReturnValue({
      data: { modelProviderOverrides: { anthropic: { hidden: true } } },
    } as unknown as ReturnType<typeof useOrganization>);
    mockUseMyClaudeCodeAccount.mockReturnValue({
      data: { state: "connected", expiresAt: "2027-06-15T00:00:00.000Z" },
      isPending: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    });

    render(<ApiKeysPage />);

    const claudeCard = within(
      screen.getByTestId(`${E2eTestId.SubscriptionProviderCard}-claude-code`),
    );
    expect(claudeCard.getByText("Connected")).toBeVisible();
    expect(
      claudeCard.getByRole("button", { name: "Disconnect" }),
    ).toBeVisible();
    expect(screen.queryByText("Enterprise plans")).not.toBeInTheDocument();
    expect(screen.queryByText("Provider API keys")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId(E2eTestId.ChatApiKeysTable),
    ).not.toBeInTheDocument();
  });
});

/** The personal subscription cards, apart from the organization section. */
function personalCards() {
  return within(screen.getByTestId(E2eTestId.SubscriptionProviderCards));
}
