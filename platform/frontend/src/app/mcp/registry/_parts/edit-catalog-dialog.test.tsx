import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import {
  useServerRulesMovePreview,
  useServerRulesMoveProgress,
} from "@/lib/openappa-github-sync.query";
import { EditCatalogContent } from "./edit-catalog-dialog";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/openappa-github-sync.query", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/openappa-github-sync.query")
  >()),
  useServerRulesMovePreview: vi.fn(),
  useServerRulesMoveProgress: vi.fn(),
}));

const mutate = vi.fn();
vi.mock("@/lib/mcp/internal-mcp-catalog.query", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/mcp/internal-mcp-catalog.query")
  >()),
  useUpdateInternalMcpCatalogItem: () => ({ mutate, isPending: false }),
  useApproveCatalogItemImage: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/lib/mcp/mcp-server.query", () => ({
  useMcpServers: () => ({ data: [] }),
}));
vi.mock("@/lib/environment.query", () => ({
  useEnvironments: () => ({
    data: { environments: [{ id: "env-launch", name: "Launch" }] },
  }),
}));
vi.mock("@/lib/organization.query", () => ({
  useDefaultEnvironment: () => ({ name: "Main" }),
}));
vi.mock("./mcp-catalog-form.utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mcp-catalog-form.utils")>()),
  // Everything the full form sends, configuration included.
  transformFormToApiData: () => ({
    name: "notes",
    description: "My notes",
    icon: null,
    labels: [],
    serverType: "local",
    multitenant: false,
    localConfig: { dockerImage: "ghcr.io/acme/notes:1", command: "node" },
    environmentId: null,
  }),
}));
vi.mock("./mcp-catalog-form", () => ({
  McpCatalogForm: ({
    onSubmit,
    detailsOnly,
  }: {
    onSubmit: (values: never, form: never) => void;
    detailsOnly?: boolean;
  }) => (
    <button
      type="button"
      data-details-only={String(!!detailsOnly)}
      onClick={() => onSubmit({} as never, { setError: vi.fn() } as never)}
    >
      Save
    </button>
  ),
}));

const item = {
  id: "cat-1",
  name: "notes",
  serverType: "local",
  effectiveActions: ["read", "use", "update", "delete", "manage-permissions"],
} as never;

function viewAs(role: "member" | "editor") {
  vi.mocked(useHasPermissions).mockImplementation(
    (permissions) =>
      ({
        // Editors may add servers to the registry; members may not.
        data:
          role === "editor" &&
          (permissions.mcpRegistry?.includes("create") ?? false),
        isLoading: false,
      }) as ReturnType<typeof useHasPermissions>,
  );
}

/** The move dialog's own Close, beside the close button every dialog has. */
function footerClose() {
  const button = screen
    .getAllByRole("button", { name: "Close" })
    .find((candidate) => candidate.dataset.slot !== "dialog-close");
  if (!button) throw new Error("The dialog's footer has no Close button");
  return button;
}

/** What the move dialog reads about the move before it is made. */
function asked(
  preview: NonNullable<ReturnType<typeof useServerRulesMovePreview>["data"]>,
) {
  vi.mocked(useServerRulesMovePreview).mockReturnValue({
    data: preview,
    isError: false,
    error: null,
  } as ReturnType<typeof useServerRulesMovePreview>);
}

describe("EditCatalogContent", () => {
  beforeEach(() => {
    mutate.mockClear();
    vi.mocked(useFeature).mockReturnValue(true);
    vi.mocked(useServerRulesMovePreview).mockReturnValue({
      data: undefined,
      isError: false,
      error: null,
    } as ReturnType<typeof useServerRulesMovePreview>);
    vi.mocked(useServerRulesMoveProgress).mockReturnValue({
      data: null,
      isFetched: true,
    } as ReturnType<typeof useServerRulesMoveProgress>);
  });

  it("lets a member who owns a server edit only its details", async () => {
    viewAs("member");
    render(<EditCatalogContent item={item} onClose={vi.fn()} />);

    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toHaveAttribute("data-details-only", "true");
    await userEvent.click(save);
    expect(mutate).toHaveBeenCalledWith(
      {
        id: "cat-1",
        data: {
          name: "notes",
          description: "My notes",
          icon: null,
          labels: [],
        },
        environmentBefore: null,
      },
      expect.anything(),
    );
  });

  it("shows what a move to another environment does with the Guardrails rules before it saves, and saves with the answer once the move is confirmed", async () => {
    viewAs("editor");
    asked({
      from: "Launch",
      to: "Main",
      delivery: "policy",
      outcome: "choice",
      reason: "Main environment policy already defines guardrails for notes",
      choices: { replace: [], keep: [] },
    });
    const onClose = vi.fn();
    render(
      <EditCatalogContent
        item={{ ...(item as object), environmentId: "env-launch" } as never}
        onClose={onClose}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    // Nothing is saved while the dialog asks.
    expect(
      screen.getByRole("dialog", {
        name: "Main environment policy already defines guardrails for notes",
      }),
    ).toHaveTextContent("Choose which rules notes follows in Main.");
    expect(vi.mocked(useServerRulesMovePreview)).toHaveBeenLastCalledWith({
      catalogId: "cat-1",
      environmentId: null,
      enabled: true,
    });
    expect(mutate).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    mutate.mockImplementationOnce((_variables, { onSuccess }) =>
      onSuccess({ guardrailsRules: { state: "applied" } }),
    );
    await userEvent.click(
      screen.getByRole("radio", { name: "Keep Main's rules" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Move server" }));

    expect(mutate).toHaveBeenLastCalledWith(
      {
        id: "cat-1",
        data: expect.objectContaining({
          environmentId: null,
          guardrailsOnMove: "keep",
        }),
        environmentBefore: "env-launch",
        // The dialog says what became of the rules, so no toast does.
        quietGuardrails: true,
      },
      expect.anything(),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("leaves the server where it is when the move is cancelled", async () => {
    viewAs("editor");
    asked({ from: "Launch", to: "Main", delivery: "policy", outcome: "none" });
    const onClose = vi.fn();
    render(
      <EditCatalogContent
        item={{ ...(item as object), environmentId: "env-launch" } as never}
        onClose={onClose}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(
      screen.getByRole("dialog", { name: "Move notes to Main?" }),
    ).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mutate).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("stays open to follow the pull request that carries the rules, and moves on once it is closed", async () => {
    viewAs("editor");
    asked({
      from: "Launch",
      to: "Main",
      delivery: "pull_request",
      outcome: "moves",
      documents: [],
    });
    const onClose = vi.fn();
    render(
      <EditCatalogContent
        item={{ ...(item as object), environmentId: "env-launch" } as never}
        onClose={onClose}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    const pullRequest = {
      number: 7,
      url: "https://github.com/acme/policies/pull/7",
    };
    mutate.mockImplementationOnce((_variables, { onSuccess }) =>
      onSuccess({ guardrailsRules: { state: "pending", pullRequest } }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Move server" }));

    const dialog = screen.getByRole("dialog", { name: "Moving notes to Main" });
    expect(dialog).toHaveTextContent("notes moved to Main");
    expect(dialog).toHaveTextContent(
      "Waiting for its checks, then it merges by itself",
    );
    expect(onClose).not.toHaveBeenCalled();

    await userEvent.click(footerClose());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("says why in the dialog when the move is refused after all, and returns to the form as it was", async () => {
    viewAs("editor");
    asked({ from: "Launch", to: "Main", delivery: "policy", outcome: "none" });
    const onClose = vi.fn();
    render(
      <EditCatalogContent
        item={{ ...(item as object), environmentId: "env-launch" } as never}
        onClose={onClose}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    mutate.mockImplementationOnce((_variables, { onError }) =>
      onError(new Error("An MCP server named notes already exists in Main.")),
    );
    await userEvent.click(screen.getByRole("button", { name: "Move server" }));

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("The server was not moved");
    expect(dialog).toHaveTextContent(
      "An MCP server named notes already exists in Main.",
    );

    await userEvent.click(footerClose());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("saves a move at once where Guardrails are not in use", async () => {
    viewAs("editor");
    vi.mocked(useFeature).mockReturnValue(false);
    render(
      <EditCatalogContent
        item={{ ...(item as object), environmentId: "env-launch" } as never}
        onClose={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mutate).toHaveBeenCalledWith(
      {
        id: "cat-1",
        data: expect.objectContaining({ environmentId: null }),
        environmentBefore: "env-launch",
      },
      expect.anything(),
    );
  });

  it("sends the configuration for someone who may add servers", async () => {
    viewAs("editor");
    render(<EditCatalogContent item={item} onClose={vi.fn()} />);

    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toHaveAttribute("data-details-only", "false");
    await userEvent.click(save);
    expect(mutate).toHaveBeenCalledWith(
      {
        id: "cat-1",
        data: expect.objectContaining({
          localConfig: { dockerImage: "ghcr.io/acme/notes:1", command: "node" },
        }),
        environmentBefore: null,
      },
      expect.anything(),
    );
  });
});
