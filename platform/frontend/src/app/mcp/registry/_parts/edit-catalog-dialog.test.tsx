import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import {
  useCheckServerRulesChange,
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
  useCheckServerRulesChange: vi.fn(),
}));

const mutate = vi.fn();
/** The name the form sends, and the form the save reports to. */
const sent = { name: "notes" };
const formApi = { setError: vi.fn() };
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
    name: sent.name,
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
      onClick={() => onSubmit({} as never, formApi as never)}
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
    formApi.setError.mockClear();
    sent.name = "notes";
    vi.mocked(useCheckServerRulesChange).mockReturnValue(vi.fn());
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

  it("shows what a rename does with the Guardrails rules before it saves, then follows the pull request that carries them", async () => {
    viewAs("editor");
    sent.name = "notes_ops";
    const check = vi.fn().mockResolvedValue({
      from: "Main",
      to: "Main",
      delivery: "pull_request",
      outcome: "moves",
      documents: [],
    });
    vi.mocked(useCheckServerRulesChange).mockReturnValue(check);
    const onClose = vi.fn();
    render(<EditCatalogContent item={item} onClose={onClose} />);

    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    // Nothing is saved while the dialog shows what changes.
    expect(
      await screen.findByRole("dialog", { name: "Rename notes to notes_ops?" }),
    ).toHaveTextContent(
      "The Guardrails rules related to notes will change accordingly.",
    );
    expect(check).toHaveBeenCalledWith({
      catalogId: "cat-1",
      environmentId: null,
      name: "notes_ops",
    });
    expect(mutate).not.toHaveBeenCalled();

    const pullRequest = {
      number: 15,
      url: "https://github.com/acme/policies/pull/15",
    };
    mutate.mockImplementationOnce((_variables, { onSuccess }) =>
      onSuccess({ guardrailsRules: { state: "pending", pullRequest } }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Rename server" }),
    );
    expect(mutate).toHaveBeenLastCalledWith(
      {
        id: "cat-1",
        data: expect.objectContaining({ name: "notes_ops" }),
        environmentBefore: null,
        quietGuardrails: true,
      },
      expect.anything(),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Renaming notes to notes_ops",
    });
    expect(dialog).toHaveTextContent("notes renamed to notes_ops");
    expect(dialog).toHaveTextContent("Pull request #15");
    expect(dialog).toHaveTextContent(
      "Waiting for its checks, then it merges by itself",
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it("renames first and then moves, each with its own preview, when one save asks for a rename the rules follow and a move", async () => {
    viewAs("editor");
    sent.name = "notes_ops";
    const check = vi.fn().mockResolvedValue({
      from: "Launch",
      to: "Launch",
      delivery: "pull_request",
      outcome: "moves",
      documents: [],
    });
    vi.mocked(useCheckServerRulesChange).mockReturnValue(check);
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
    expect(
      await screen.findByRole("dialog", { name: "Rename notes to notes_ops?" }),
    ).toHaveTextContent(
      "Then notes_ops moves to Main. What that move does with its Guardrails rules is shown once the rename is done.",
    );
    expect(check).toHaveBeenCalledWith({
      catalogId: "cat-1",
      environmentId: "env-launch",
      name: "notes_ops",
    });

    const pullRequest = {
      number: 16,
      url: "https://github.com/acme/policies/pull/16",
    };
    mutate.mockImplementationOnce((_variables, { onSuccess }) =>
      onSuccess({ guardrailsRules: { state: "applied", pullRequest } }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Rename server" }),
    );
    // The rename leaves the server where it is.
    expect(mutate).toHaveBeenLastCalledWith(
      {
        id: "cat-1",
        data: expect.objectContaining({
          name: "notes_ops",
          environmentId: "env-launch",
        }),
        environmentBefore: "env-launch",
        quietGuardrails: true,
      },
      expect.anything(),
    );
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "notes renamed to notes_ops",
    );
    expect(onClose).not.toHaveBeenCalled();

    // Its rules stand under the new name: the move is shown next.
    await userEvent.click(screen.getByRole("button", { name: "Move to Main" }));
    expect(
      await screen.findByRole("dialog", { name: "Move notes_ops to Main?" }),
    ).toBeInTheDocument();
    expect(vi.mocked(useServerRulesMovePreview)).toHaveBeenLastCalledWith({
      catalogId: "cat-1",
      environmentId: null,
      enabled: true,
    });
    mutate.mockImplementationOnce((_variables, { onSuccess }) =>
      onSuccess({ guardrailsRules: { state: "applied" } }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Move server" }));
    expect(mutate).toHaveBeenLastCalledWith(
      {
        id: "cat-1",
        data: { environmentId: null },
        environmentBefore: "env-launch",
        quietGuardrails: true,
      },
      expect.anything(),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("opens the dialog at once while it reads what a rename does; one that changes no Guardrails rules says so and saves once confirmed, and a name the policy holds is refused there and marked on the Name field", async () => {
    viewAs("editor");
    sent.name = "notes_ops";
    // Each read is held until the test lets it answer.
    let answer: (preview: unknown) => void = () => {};
    const check = vi.fn(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    vi.mocked(useCheckServerRulesChange).mockReturnValue(check as never);
    const onClose = vi.fn();
    render(<EditCatalogContent item={item} onClose={onClose} />);

    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    const dialog = screen.getByRole("dialog", {
      name: "Rename notes to notes_ops?",
    });
    expect(dialog).toHaveTextContent(
      "Checking what happens to its Guardrails rules…",
    );
    // The dialog waits for the form's read, and reads nothing itself.
    expect(vi.mocked(useServerRulesMovePreview)).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: false }),
    );
    act(() =>
      answer({
        from: "Main",
        to: "Main",
        delivery: "policy",
        outcome: "none",
      }),
    );
    expect(
      await within(dialog).findByText(
        "No Guardrails rules change with the new name.",
      ),
    ).toBeInTheDocument();
    expect(mutate).not.toHaveBeenCalled();
    mutate.mockImplementationOnce((_variables, { onSuccess }) =>
      onSuccess({ guardrailsRules: null }),
    );
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Rename server" }),
    );
    expect(mutate).toHaveBeenLastCalledWith(
      {
        id: "cat-1",
        data: expect.objectContaining({ name: "notes_ops" }),
        environmentBefore: null,
        quietGuardrails: true,
      },
      expect.anything(),
    );
    expect(onClose).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    act(() =>
      answer({
        from: "Main",
        to: "Main",
        delivery: "policy",
        outcome: "refused",
        reason:
          "Guardrails policy rules exist for server name notes_ops and would collide. Choose another name.",
        nameConflict: true,
      }),
    );
    const refused = await screen.findByRole("dialog", {
      name: "notes can't be renamed to notes_ops",
    });
    expect(refused).toHaveTextContent(
      "Guardrails policy rules exist for server name notes_ops and would collide. Choose another name.",
    );
    expect(formApi.setError).toHaveBeenCalledWith("name", {
      type: "server",
      message:
        "Guardrails policy rules exist for server name notes_ops and would collide. Choose another name.",
    });
    expect(mutate).toHaveBeenCalledTimes(1);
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
