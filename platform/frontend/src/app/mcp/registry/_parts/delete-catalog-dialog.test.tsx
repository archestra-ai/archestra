import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useFeature } from "@/lib/config/config.query";
import {
  useServerRulesMovePreview,
  useServerRulesMoveProgress,
} from "@/lib/openappa-github-sync.query";
import { DeleteCatalogDialog } from "./delete-catalog-dialog";

vi.mock("@/lib/config/config.query");
vi.mock("@/lib/openappa-github-sync.query", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/openappa-github-sync.query")
  >()),
  useServerRulesMovePreview: vi.fn(),
  useServerRulesMoveProgress: vi.fn(),
}));
const mutate = vi.fn();
const mutateAsync = vi.fn();
vi.mock("@/lib/mcp/internal-mcp-catalog.query", () => ({
  useDeleteInternalMcpCatalogItem: () => ({
    mutate,
    mutateAsync,
    isPending: false,
  }),
}));
vi.mock("@/lib/mcp/mcp-server.query", () => ({
  useMcpServers: () => ({ data: [{ catalogId: "cat-1" }] }),
}));

type Preview = NonNullable<
  ReturnType<typeof useServerRulesMovePreview>["data"]
>;

const item = {
  id: "cat-1",
  name: "notes",
  environmentId: "env-launch",
} as never;

const DELETED = {
  path: "environments/launch/appa.toml",
  change: "changed" as const,
  before:
    '[[policy.tool]]\nname = "notes__read"\ndelta = {}\n\n[[policy.tool]]\nname = "wiki__read"\ndelta = {}\n',
  after: '[[policy.tool]]\nname = "wiki__read"\ndelta = {}\n',
  diff: '--- a/environments/launch/appa.toml\n+++ b/environments/launch/appa.toml\n@@ -1,6 +1,3 @@\n-[[policy.tool]]\n-name = "notes__read"\n-delta = {}\n-\n [[policy.tool]]\n name = "wiki__read"\n delta = {}\n',
  kind: "policy" as const,
  environment: "Launch",
};

function found(preview: Preview) {
  vi.mocked(useServerRulesMovePreview).mockReturnValue({
    data: preview,
    isError: false,
    error: null,
  } as ReturnType<typeof useServerRulesMovePreview>);
}

function footerButton(dialog: HTMLElement, name: string) {
  const button = within(dialog)
    .getAllByRole("button", { name })
    .find((candidate) => !candidate.querySelector(".sr-only"));
  if (!button) throw new Error(`The dialog has no ${name} in its footer`);
  return button;
}

describe("DeleteCatalogDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useFeature).mockReturnValue(true);
    vi.mocked(useServerRulesMoveProgress).mockReturnValue({
      data: null,
      isFetched: true,
    } as ReturnType<typeof useServerRulesMoveProgress>);
  });

  it("shows the Guardrails rules a deletion deletes before it is confirmed, then follows its pull request; a stray key does not close it", async () => {
    found({
      from: "Launch",
      to: "Launch",
      delivery: "pull_request",
      outcome: "moves",
      documents: [DELETED],
    });
    const onClose = vi.fn();
    const onDeleted = vi.fn();
    const onFollowing = vi.fn();
    const user = userEvent.setup();
    render(
      <DeleteCatalogDialog
        item={item}
        onClose={onClose}
        onDeleted={onDeleted}
        onFollowing={onFollowing}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Delete notes?" });
    expect(vi.mocked(useServerRulesMovePreview)).toHaveBeenLastCalledWith({
      catalogId: "cat-1",
      environmentId: "env-launch",
      deleting: true,
      enabled: true,
    });
    expect(dialog).toHaveTextContent(
      "Deleting this catalog item will uninstall all of them.",
    );
    expect(dialog).toHaveTextContent(
      "notes's own Guardrails rules will be deleted with it. Review below.",
    );
    expect(dialog).toHaveTextContent("Policy of Launch");
    expect(mutate).not.toHaveBeenCalled();

    const pullRequest = {
      number: 41,
      url: "https://github.com/acme/policies/pull/41",
    };
    mutate.mockImplementationOnce((_variables, { onSuccess }) =>
      onSuccess({
        success: true,
        guardrailsRules: { state: "pending", pullRequest },
      }),
    );
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(mutate).toHaveBeenCalledWith(
      { id: "cat-1", quietGuardrails: true },
      expect.anything(),
    );
    expect(onFollowing).toHaveBeenCalledWith(true);
    const running = screen.getByRole("dialog", { name: "Deleting notes" });
    expect(running).toHaveTextContent("notes deleted");
    expect(running).toHaveTextContent("#41");
    expect(running).toHaveTextContent(
      "Waiting for its checks, then it merges by itself",
    );
    expect(running).toHaveTextContent("Git sync applies it");
    expect(running).toHaveTextContent(
      "You can close this window. Guardrails keep updating in the background, and Show progress on the MCP registry opens this again.",
    );

    await user.keyboard("{Escape}");
    expect(onClose).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();

    await user.click(footerButton(running, "Close"));
    expect(onDeleted).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("says why a deletion its Guardrails rules could not follow is refused, and offers no Delete", async () => {
    found({
      from: "Launch",
      to: "Launch",
      delivery: "pull_request",
      outcome: "refused",
      reason:
        "notes can't be deleted: its Guardrails rules get deleted through the Archestra GitHub App, and Git sync reads the policy repository without it.",
    });
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<DeleteCatalogDialog item={item} onClose={onClose} />);

    const dialog = screen.getByRole("dialog", {
      name: "notes can't be deleted",
    });
    expect(dialog).toHaveTextContent(
      "its Guardrails rules get deleted through the Archestra GitHub App",
    );
    expect(
      within(dialog).queryByRole("button", { name: "Delete" }),
    ).not.toBeInTheDocument();
    await user.click(footerButton(dialog, "Close"));
    expect(onClose).toHaveBeenCalledOnce();
    expect(mutate).not.toHaveBeenCalled();
  });

  it("deletes a server with no Guardrails rules of its own and closes, with nothing to follow", async () => {
    found({
      from: "Launch",
      to: "Launch",
      delivery: "pull_request",
      outcome: "none",
    });
    const onClose = vi.fn();
    const onDeleted = vi.fn();
    const user = userEvent.setup();
    render(
      <DeleteCatalogDialog
        item={item}
        onClose={onClose}
        onDeleted={onDeleted}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "Delete notes?" });
    expect(dialog).toHaveTextContent(
      "notes has no Guardrails rules of its own, so the policy does not change.",
    );
    mutate.mockImplementationOnce((_variables, { onSuccess }) =>
      onSuccess({ success: true }),
    );
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(onDeleted).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("without Guardrails, asks as it always did", async () => {
    vi.mocked(useFeature).mockReturnValue(false);
    mutateAsync.mockResolvedValue({ success: true });
    const onClose = vi.fn();
    const onDeleted = vi.fn();
    const user = userEvent.setup();
    render(
      <DeleteCatalogDialog
        item={item}
        onClose={onClose}
        onDeleted={onDeleted}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "Delete Catalog Item" });
    expect(dialog).toHaveTextContent(
      'Are you sure you want to delete "notes"?',
    );
    expect(vi.mocked(useServerRulesMovePreview)).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(mutateAsync).toHaveBeenCalledWith({ id: "cat-1" });
    expect(onDeleted).toHaveBeenCalledOnce();
  });
});
