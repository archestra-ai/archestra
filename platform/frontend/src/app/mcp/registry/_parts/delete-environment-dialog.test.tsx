import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { useFeature } from "@/lib/config/config.query";
import {
  type EnvironmentDependent,
  type EnvironmentWithAssignedCount,
  useDeleteEnvironment,
  useEnvironmentDependents,
  useEnvironments,
} from "@/lib/environment.query";
import { useUpdateInternalMcpCatalogItem } from "@/lib/mcp/internal-mcp-catalog.query";
import {
  useAppaGithubSync,
  useEnvironmentFoldersDeletionPreview,
  useServerRulesMovePreviews,
  useServerRulesMoveProgresses,
} from "@/lib/openappa-github-sync.query";
import { useDefaultEnvironment } from "@/lib/organization.query";
import { DeleteEnvironmentDialog } from "./delete-environment-dialog";

vi.mock("@/lib/environment.query", () => ({
  useDeleteEnvironment: vi.fn(),
  useEnvironmentDependents: vi.fn(),
  useEnvironments: vi.fn(),
}));
vi.mock("@/lib/organization.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/mcp/internal-mcp-catalog.query", () => ({
  useUpdateInternalMcpCatalogItem: vi.fn(),
}));
vi.mock("@/lib/openappa-github-sync.query", () => ({
  useAppaGithubSync: vi.fn(),
  useEnvironmentFoldersDeletionPreview: vi.fn(),
  useServerRulesMovePreview: vi.fn(),
  useServerRulesMovePreviews: vi.fn(),
  useServerRulesMoveProgress: vi.fn(),
  useServerRulesMoveProgresses: vi.fn(),
}));

type Preview = NonNullable<
  ReturnType<typeof useServerRulesMovePreviews>[number]["data"]
>;
type Progress = NonNullable<
  ReturnType<typeof useServerRulesMoveProgresses>[number]["data"]
>;
type Folders = NonNullable<
  NonNullable<
    ReturnType<typeof useAppaGithubSync>["data"]
  >["environmentFolders"]
>;

const mutate = vi.fn();
const remove = vi.fn();
const move = vi.fn();
const onClose = vi.fn();
const target = {
  id: "source",
  name: "Retiring",
  namespace: "retiring",
  networkPolicy: null,
  assignedCatalogCount: 1,
} as EnvironmentWithAssignedCount;

function dependent(
  overrides: Partial<EnvironmentDependent> = {},
): EnvironmentDependent {
  return {
    kind: "mcpServer",
    id: "catalog",
    name: "Example tools",
    canReassign: true,
    blockedReason: null,
    // The server sends null; the generated client types nullable enums as
    // non-null, so say so explicitly.
    blockedCode: null as unknown as EnvironmentDependent["blockedCode"],
    ...overrides,
  };
}

function setDependents(
  dependents: EnvironmentDependent[],
  overrides = {},
  usageLimitCount = 0,
) {
  vi.mocked(useEnvironmentDependents).mockReturnValue({
    data: { dependents, usageLimitCount },
    isPending: false,
    isError: false,
    isFetching: false,
    ...overrides,
  } as ReturnType<typeof useEnvironmentDependents>);
}

/** What each server's move was read to do, by its catalog id. */
function setPreviews(byId: Record<string, Preview | Error>) {
  vi.mocked(useServerRulesMovePreviews).mockImplementation(
    ({ catalogIds }) =>
      catalogIds.map((id) => {
        const read = byId[id];
        return read instanceof Error
          ? { data: undefined, isError: true, error: read }
          : { data: read, isError: false, error: null };
      }) as ReturnType<typeof useServerRulesMovePreviews>,
  );
}

/** Each server's pull request as last read, by its catalog id. */
function setProgress(byId: Record<string, Progress | null>) {
  vi.mocked(useServerRulesMoveProgresses).mockImplementation(
    ({ servers }) =>
      servers.map(({ catalogId }) => ({
        data: byId[catalogId] ?? null,
        refetch: async () => ({ data: byId[catalogId] ?? null }),
      })) as unknown as ReturnType<typeof useServerRulesMoveProgresses>,
  );
}

/** The repository's folders as Git sync's status says them; `syncing`, with Git sync on. */
function setFolders(folders?: Folders, syncing = false) {
  const data = {
    environmentFolders: folders,
    ...(syncing ? { enabled: true, source: { repo: "acme/policies" } } : {}),
  };
  vi.mocked(useAppaGithubSync).mockReturnValue({
    data,
    refetch: async () => ({ data }),
  } as unknown as ReturnType<typeof useAppaGithubSync>);
}

const PULL = { number: 7, url: "https://github.com/acme/policies/pull/7" };

/** A move of `server` that takes one rule from Retiring's policy to Keep's. */
function carried(server: string, delivery: Preview["delivery"]): Preview {
  const rule = `[[policy.tool]]\nname = "${server}__read"\ndelta = {}\n`;
  return {
    from: "Retiring",
    to: "Keep",
    delivery,
    outcome: "moves",
    documents: [
      {
        path: "environments/keep/appa.toml",
        change: "changed",
        before: "",
        after: rule,
        diff: `--- a/environments/keep/appa.toml\n+++ b/environments/keep/appa.toml\n@@ -0,0 +1,3 @@\n+[[policy.tool]]\n+name = "${server}__read"\n+delta = {}\n`,
        kind: "policy",
        environment: "Keep",
      },
    ],
  };
}

const NOTHING: Preview = {
  from: "Retiring",
  to: "Keep",
  delivery: "policy",
  outcome: "none",
};

async function pick(name: string) {
  const user = userEvent.setup();
  await user.click(screen.getByRole("combobox", { name: "Move to" }));
  await user.click(screen.getByRole("option", { name }));
  return user;
}

/** The footer's Close button: the dialog's corner has one of that name too. */
function footerClose(dialog: HTMLElement) {
  const button = within(dialog)
    .getAllByRole("button", { name: "Close" })
    .find((candidate) => !candidate.querySelector(".sr-only"));
  if (!button) throw new Error("The dialog has no Close button in its footer");
  return button;
}

/** A promise a test settles when it wants the request to answer. */
function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe("DeleteEnvironmentDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useDeleteEnvironment).mockReturnValue({
      mutate,
      mutateAsync: remove,
      isPending: false,
      isError: false,
    } as unknown as ReturnType<typeof useDeleteEnvironment>);
    remove.mockReset().mockResolvedValue(undefined);
    vi.mocked(useUpdateInternalMcpCatalogItem).mockReturnValue({
      mutateAsync: move,
    } as unknown as ReturnType<typeof useUpdateInternalMcpCatalogItem>);
    move.mockReset().mockResolvedValue({});
    // Without Guardrails, unless a test turns them on.
    vi.mocked(useFeature).mockReturnValue(false);
    setPreviews({});
    setProgress({});
    setFolders();
    vi.mocked(useEnvironmentFoldersDeletionPreview).mockReturnValue({
      data: undefined,
      isError: false,
    } as unknown as ReturnType<typeof useEnvironmentFoldersDeletionPreview>);
    vi.mocked(useDefaultEnvironment).mockReturnValue({
      name: "Default",
      namespace: null,
      networkPolicy: null,
    } as ReturnType<typeof useDefaultEnvironment>);
    vi.mocked(useEnvironments).mockReturnValue({
      data: {
        environments: [
          { id: "source", name: "Retiring", deployKinds: ["mcpRegistry"] },
          {
            id: "target",
            name: "Keep",
            namespace: "keep",
            networkPolicy: {
              egressMode: "off",
              domainPreset: "none",
              allowedDomains: [],
              allowedCidrs: [],
            },
            deployKinds: ["mcpRegistry", "agent"],
          },
          { id: "restricted", name: "Unavailable", deployKinds: [] },
        ],
      },
    } as unknown as ReturnType<typeof useEnvironments>);
    setDependents([dependent()]);
  });

  test("groups every kind of dependent and lists usage limits as deleted", () => {
    setDependents(
      [
        dependent({ kind: "agent", id: "a", name: "Triage" }),
        dependent({ kind: "mcpGateway", id: "g", name: "Edge" }),
        dependent(),
        dependent({ kind: "app", id: "p", name: "Board" }),
        dependent({ kind: "skill", id: "s", name: "runbook" }),
        dependent({ kind: "knowledgeConnector", id: "k", name: "Docs" }),
      ],
      {},
      2,
    );
    render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
    for (const heading of [
      "Agent",
      "MCP gateway",
      "MCP server",
      "MCP App",
      "Skill",
      "Knowledge connector",
      "Usage limits",
    ]) {
      expect(screen.getByText(heading)).toBeInTheDocument();
    }
    expect(screen.getByRole("link", { name: "Example tools" })).toHaveAttribute(
      "href",
      "/mcp/registry?search=Example%20tools",
    );
    expect(
      screen.getByText(/Moving changes how these objects run/),
    ).toBeInTheDocument();
  });

  test("names the destination's changes, then moves and deletes", async () => {
    render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
    expect(
      screen.getByRole("button", { name: "Move and delete" }),
    ).toBeDisabled();
    await userEvent.click(screen.getByRole("combobox", { name: "Move to" }));
    expect(
      screen.queryByRole("option", { name: "Retiring" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("option", { name: "Unavailable" }),
    ).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("option", { name: "Keep" }));
    expect(useEnvironmentDependents).toHaveBeenLastCalledWith(
      "source",
      "target",
    );
    expect(
      screen.getByText(/go from Public internet to Block all egress/),
    ).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "Move and delete" }),
    );
    // Everything moves with the delete, and the dialog stays to say so.
    expect(remove).toHaveBeenCalledWith({
      id: "source",
      targetEnvironmentId: "target",
      quiet: true,
    });
    expect(move).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog", {
      name: "Retiring deleted",
    });
    expect(dialog).toHaveTextContent("1 object moved to Keep");
    expect(dialog).toHaveTextContent("Retiring deleted");
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  test("lists the objects the destination refuses first, each with its own reason", async () => {
    const reason =
      "Connects to example.com, but Keep blocks all outbound internet.";
    setDependents([
      dependent({ blockedCode: "egress", blockedReason: reason }),
      dependent({
        id: "second",
        name: "Second",
        blockedCode: "egress",
        blockedReason: reason,
      }),
      dependent({ kind: "agent", id: "agent", name: "Triage" }),
    ]);
    render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
    await pick("Keep");
    // Each object says why it can't move, once: no line sums them up again.
    expect(screen.getAllByText(reason)).toHaveLength(2);
    expect(screen.queryByText(/listed under/)).not.toBeInTheDocument();
    expect(screen.queryByText(/2 MCP servers connect/)).not.toBeInTheDocument();
    expect(screen.getByText(/Can't move to/)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Move and delete" }),
    ).toBeDisabled();
  });

  test("says when an MCP server's Guardrails rules can't move with it", async () => {
    const reason =
      "Keep environment policy already defines guardrails for Example tools. Move Example tools there on its own first, to choose which rules it follows.";
    setDependents([
      dependent({ blockedCode: "guardrails", blockedReason: reason }),
    ]);
    render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
    await pick("Keep");
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(
      screen.queryByText(/Guardrails rules that can't move to Keep/),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Move and delete" }),
    ).toBeDisabled();
  });

  test("supports moving to Default", async () => {
    render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
    const user = await pick("Default");
    await user.click(screen.getByRole("button", { name: "Move and delete" }));
    expect(remove).toHaveBeenCalledWith({
      id: "source",
      targetEnvironmentId: "default",
      quiet: true,
    });
  });

  test("keeps the ordinary confirmation for unused environments", async () => {
    setDependents([]);
    render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(mutate).toHaveBeenCalledWith({ id: "source" }, expect.any(Object));
  });

  test("under Git sync, shows the folder an unused environment's deletion removes before it is confirmed, then follows the pull request that removes it", async () => {
    vi.mocked(useFeature).mockReturnValue(true);
    setDependents([]);
    setFolders(
      {
        state: "current",
        changes: [],
        autoMerge: true,
        checkedAt: "2026-01-01T10:00:00.000Z",
      },
      true,
    );
    vi.mocked(useEnvironmentFoldersDeletionPreview).mockReturnValue({
      data: {
        delivery: "pull_request",
        outcome: "moves",
        changes: [
          "Removes environments/retiring: the Retiring environment was deleted in Archestra.",
        ],
        documents: [
          {
            path: "environments/retiring/appa.toml",
            change: "removed",
            before: 'include = ["mcp/*.toml"]\n',
            after: "",
            diff: '--- a/environments/retiring/appa.toml\n+++ /dev/null\n@@ -1 +0,0 @@\n-include = ["mcp/*.toml"]\n',
            kind: "policy",
            environment: "Retiring",
          },
        ],
      },
      isError: false,
    } as unknown as ReturnType<typeof useEnvironmentFoldersDeletionPreview>);
    const view = render(
      <DeleteEnvironmentDialog target={target} onClose={onClose} />,
    );
    const asked = screen.getByRole("dialog", { name: "Delete Retiring?" });
    expect(asked).toHaveTextContent("This removes the Retiring environment.");
    expect(asked).toHaveTextContent(
      "Retiring's folder on the policy repository goes with it.",
    );
    expect(asked).toHaveTextContent("environments/retiring/appa.toml");
    expect(mutate).not.toHaveBeenCalled();

    mutate.mockImplementationOnce((_variables, options) =>
      options?.onSuccess?.(undefined),
    );
    await userEvent.click(
      within(asked).getByRole("button", { name: "Delete environment" }),
    );
    expect(mutate).toHaveBeenCalledWith(
      { id: "source", quiet: true },
      expect.any(Object),
    );
    const running = await screen.findByRole("dialog", {
      name: "Deleting Retiring",
    });
    await waitFor(() => expect(running).toHaveTextContent("Retiring deleted"));
    // The folders are looked at after the delete: its pull request shows.
    setFolders(
      {
        state: "pull_open",
        changes: [
          "Removes environments/retiring: the Retiring environment was deleted in Archestra.",
        ],
        pull: { number: 9, url: "https://github.com/acme/policies/pull/9" },
        autoMerge: true,
        checkedAt: "2026-01-01T10:00:05.000Z",
      },
      true,
    );
    view.rerender(
      <DeleteEnvironmentDialog target={target} onClose={onClose} />,
    );
    expect(within(running).getByRole("link", { name: "#9" })).toHaveAttribute(
      "href",
      "https://github.com/acme/policies/pull/9",
    );
    expect(running).toHaveTextContent(
      "You can close this window. Environment guardrails keep updating in the background.",
    );
    // A stray key does not lose it.
    await userEvent.keyboard("{Escape}");
    expect(onClose).not.toHaveBeenCalled();
  });

  test("does not offer reassignment without permission", () => {
    setDependents([
      dependent({
        id: null,
        name: "MCP server you cannot view",
        canReassign: false,
      }),
    ]);
    render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
    expect(screen.getByText(/You need permission/)).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Move to" })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Move and delete" }),
    ).toBeDisabled();
  });

  test.each([{ isPending: true }, { isError: true }, { isFetching: true }])(
    "prevents deletion with unresolved dependents: %j",
    (state) => {
      setDependents([], state);
      render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
      expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
    },
  );

  test("a delete that fails says why on its row, and the dialog stays open", async () => {
    remove.mockRejectedValue(new Error("Keep is out of room."));
    render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
    const user = await pick("Keep");
    await user.click(screen.getByRole("button", { name: "Move and delete" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Deleting Retiring",
    });
    await waitFor(() =>
      expect(dialog).toHaveTextContent("Retiring was not deleted"),
    );
    expect(dialog).toHaveTextContent(
      "Keep is out of room. Anything already moved stays in its new environment; review what's left and try again.",
    );
    expect(onClose).not.toHaveBeenCalled();
    await user.click(footerClose(dialog));
    expect(onClose).toHaveBeenCalledOnce();
  });

  describe("with Guardrails", () => {
    beforeEach(() => {
      vi.mocked(useFeature).mockReturnValue(true);
      setDependents([
        dependent({ id: "crm", name: "crm" }),
        dependent({ id: "notes", name: "notes" }),
        dependent({ kind: "agent", id: "agent", name: "Triage" }),
      ]);
    });

    test("shows what each server's move does with its rules before it is confirmed", async () => {
      setPreviews({ crm: carried("crm", "policy"), notes: NOTHING });
      render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
      // Nothing is read, or said, before a destination is picked.
      expect(screen.queryByText(/Guardrails rules/)).not.toBeInTheDocument();
      await pick("Keep");
      expect(useServerRulesMovePreviews).toHaveBeenLastCalledWith({
        catalogIds: ["crm", "notes"],
        environmentId: "target",
        enabled: true,
      });
      const dialog = screen.getByRole("dialog");
      expect(dialog).toHaveTextContent(
        "The Guardrails rules related to crm will change accordingly. Review below.",
      );
      expect(
        within(dialog).getByRole("heading", { name: "Policy of Keep" }),
      ).toBeInTheDocument();
      expect(dialog).toHaveTextContent("environments/keep/appa.toml");
      expect(dialog).toHaveTextContent('name = "crm__read"');
      expect(
        screen.getByRole("button", { name: "Move and delete" }),
      ).toBeEnabled();
    });

    test("says so when no server has rules to take", async () => {
      setPreviews({ crm: NOTHING, notes: NOTHING });
      render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
      await pick("Keep");
      expect(screen.getByRole("dialog")).toHaveTextContent(
        "No Guardrails rules will be moved with the MCP servers. They have no own Guardrails rules in Retiring environment.",
      );
    });

    test("under Git sync, shows the environment's folder removed beside each server's move", async () => {
      setPreviews({ crm: NOTHING, notes: NOTHING });
      setFolders(undefined, true);
      vi.mocked(useEnvironmentFoldersDeletionPreview).mockReturnValue({
        data: {
          delivery: "pull_request",
          outcome: "moves",
          changes: [],
          documents: [
            {
              path: "environments/retiring/environment.toml",
              change: "removed",
              before: "schema = 1\n",
              after: "",
              diff: "--- a/environments/retiring/environment.toml\n+++ /dev/null\n@@ -1 +0,0 @@\n-schema = 1\n",
              kind: "manifest",
              environment: "Retiring",
            },
          ],
        },
        isError: false,
      } as unknown as ReturnType<typeof useEnvironmentFoldersDeletionPreview>);
      render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
      await pick("Keep");
      const dialog = screen.getByRole("dialog");
      expect(dialog).toHaveTextContent(
        "Retiring's folder on the policy repository goes with it, through a pull request.",
      );
      expect(dialog).toHaveTextContent("Former policy folder of Retiring");
      expect(dialog).toHaveTextContent(
        "environments/retiring/environment.toml",
      );
    });

    test("waits for every server's rules to be read before it can be confirmed", async () => {
      setPreviews({ crm: carried("crm", "policy") });
      render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
      await pick("Keep");
      expect(
        screen.getByText("Checking what happens to the Guardrails rules…"),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Move and delete" }),
      ).toBeDisabled();
    });

    test("says why when the rules could not be read, and is not confirmed", async () => {
      setPreviews({
        crm: new Error("The policy repository did not answer."),
        notes: NOTHING,
      });
      render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
      await pick("Keep");
      expect(
        screen.getByText("Could not check the Guardrails rules"),
      ).toBeInTheDocument();
      expect(
        screen.getByText("The policy repository did not answer."),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Move and delete" }),
      ).toBeDisabled();
    });

    test("moves each server in turn, then the rest with the delete, and follows it row by row", async () => {
      setPreviews({ crm: carried("crm", "policy"), notes: NOTHING });
      const first = pending<object>();
      const second = pending<object>();
      const removed = pending<undefined>();
      move
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      remove.mockReturnValue(removed.promise);
      render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
      const user = await pick("Keep");
      await user.click(screen.getByRole("button", { name: "Move and delete" }));

      const dialog = await screen.findByRole("dialog", {
        name: "Deleting Retiring",
      });
      // The first server moves; the others wait their turn.
      expect(move).toHaveBeenCalledExactlyOnceWith({
        id: "crm",
        data: { environmentId: "target" },
        environmentBefore: "source",
        quietGuardrails: "always",
      });
      expect(dialog).toHaveTextContent("Moving crm to Keep…");
      expect(dialog).toHaveTextContent("notes moves to Keep");
      expect(dialog).toHaveTextContent("1 other object moves to Keep");
      expect(dialog).toHaveTextContent(
        "Retiring is deleted once everything has moved",
      );
      // A run under way is not closed.
      expect(footerClose(dialog)).toBeDisabled();
      await user.keyboard("{Escape}");
      expect(onClose).not.toHaveBeenCalled();

      first.resolve({ guardrailsRules: { state: "applied" } });
      await waitFor(() => expect(move).toHaveBeenCalledTimes(2));
      expect(move).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: "notes" }),
      );
      expect(dialog).toHaveTextContent("crm moved to Keep");
      expect(dialog).toHaveTextContent(
        "Guardrails rules moved to the policy of Keep",
      );
      expect(remove).not.toHaveBeenCalled();

      second.resolve({});
      await waitFor(() =>
        expect(remove).toHaveBeenCalledWith({
          id: "source",
          targetEnvironmentId: "target",
          quiet: true,
        }),
      );
      expect(dialog).toHaveTextContent("notes moved to Keep");
      // A server with no rules to take says so with no row of its own.
      expect(dialog).not.toHaveTextContent("so nothing moved with it");
      expect(dialog).toHaveTextContent("Moving 1 other object to Keep…");
      expect(dialog).toHaveTextContent("Deleting Retiring…");

      removed.resolve(undefined);
      await screen.findByRole("dialog", { name: "Retiring deleted" });
      expect(dialog).toHaveTextContent("1 other object moved to Keep");
      // What it followed closes from Done only, never by a stray key.
      await user.keyboard("{Escape}");
      expect(onClose).not.toHaveBeenCalled();
      await user.click(within(dialog).getByRole("button", { name: "Done" }));
      expect(onClose).toHaveBeenCalledOnce();
    });

    test("with Git sync, follows each server's pull request, deletes the environment once the rules it carries have merged, and follows the one for the environment's folder", async () => {
      setPreviews({ crm: carried("crm", "pull_request"), notes: NOTHING });
      // A pull request an earlier move of notes opened is not this run's.
      setProgress({
        notes: { state: "applied", pullRequest: { ...PULL, number: 3 } },
      });
      const looked = "2026-01-01T10:00:00.000Z";
      setFolders({
        state: "current",
        changes: [],
        autoMerge: true,
        checkedAt: looked,
      });
      move.mockResolvedValueOnce({
        guardrailsRules: { state: "pending", pullRequest: PULL, reason: "" },
      });
      const view = render(
        <DeleteEnvironmentDialog target={target} onClose={onClose} />,
      );
      const user = await pick("Keep");
      await user.click(screen.getByRole("button", { name: "Move and delete" }));
      const dialog = await screen.findByRole("dialog", {
        name: "Deleting Retiring",
      });
      await waitFor(() =>
        expect(
          within(dialog).getByRole("link", { name: "#7" }),
        ).toHaveAttribute("href", PULL.url),
      );
      expect(dialog).toHaveTextContent(
        "Waiting for its checks, then it merges by itself",
      );
      expect(dialog).not.toHaveTextContent("#3");
      // crm's rules are still in Retiring's folder, which goes with it.
      expect(dialog).toHaveTextContent(
        "Retiring is deleted once everything has moved",
      );
      expect(remove).not.toHaveBeenCalled();

      // The server's pull request is held: the delete still waits.
      setProgress({
        crm: {
          state: "opened",
          pullRequest: PULL,
          held: "a review is required",
        },
      });
      view.rerender(
        <DeleteEnvironmentDialog target={target} onClose={onClose} />,
      );
      expect(dialog).toHaveTextContent(
        "The pull request did not merge by itself: a review is required.",
      );
      expect(remove).not.toHaveBeenCalled();

      // Merged, the rules are in Keep's folder: the environment goes.
      setProgress({ crm: { state: "merged", pullRequest: PULL } });
      view.rerender(
        <DeleteEnvironmentDialog target={target} onClose={onClose} />,
      );
      await screen.findByRole("dialog", { name: "Retiring deleted" });
      expect(remove).toHaveBeenCalledOnce();
      // The folders were last looked at before the delete: nothing to say yet.
      expect(dialog).toHaveTextContent(
        "Checking its folder on the policy repository…",
      );

      // The folder's pull request opens.
      setFolders({
        state: "pull_open",
        changes: [
          "Removes environments/retiring: the Retiring environment was deleted in Archestra.",
        ],
        pull: { number: 8, url: "https://github.com/acme/policies/pull/8" },
        autoMerge: true,
        checkedAt: "2026-01-01T10:00:05.000Z",
      });
      view.rerender(
        <DeleteEnvironmentDialog target={target} onClose={onClose} />,
      );
      expect(within(dialog).getByRole("link", { name: "#8" })).toHaveAttribute(
        "href",
        "https://github.com/acme/policies/pull/8",
      );
      expect(dialog).toHaveTextContent(
        "opened on the policy repository. Removes environments/retiring: the Retiring environment was deleted in Archestra.",
      );
      expect(dialog).toHaveTextContent(
        "You can close this window. Environment guardrails keep updating in the background.",
      );

      // Merged and applied, the folders match again.
      setFolders({
        state: "current",
        changes: [],
        autoMerge: true,
        checkedAt: "2026-01-01T10:00:40.000Z",
      });
      view.rerender(
        <DeleteEnvironmentDialog target={target} onClose={onClose} />,
      );
      expect(
        within(dialog).getByRole("link", { name: "#8" }),
      ).toBeInTheDocument();
      expect(dialog).not.toHaveTextContent(
        "Nothing is left to change on the policy repository",
      );
      expect(dialog).not.toHaveTextContent("You can close this window");
    });

    test("with Git sync, a server whose pull request closes goes back to its rules, and the environment is not deleted", async () => {
      setPreviews({ crm: carried("crm", "pull_request"), notes: NOTHING });
      setFolders(
        {
          state: "current",
          changes: [],
          autoMerge: true,
          checkedAt: "2026-01-01T10:00:00.000Z",
        },
        true,
      );
      move.mockResolvedValueOnce({
        guardrailsRules: { state: "pending", pullRequest: PULL, reason: "" },
      });
      const view = render(
        <DeleteEnvironmentDialog target={target} onClose={onClose} />,
      );
      const user = await pick("Keep");
      await user.click(screen.getByRole("button", { name: "Move and delete" }));
      const dialog = await screen.findByRole("dialog", {
        name: "Deleting Retiring",
      });
      // crm, then notes.
      await waitFor(() => expect(move).toHaveBeenCalledTimes(2));

      setProgress({ crm: { state: "closed", pullRequest: PULL } });
      view.rerender(
        <DeleteEnvironmentDialog target={target} onClose={onClose} />,
      );
      await waitFor(() =>
        expect(dialog).toHaveTextContent("Retiring was not deleted"),
      );
      expect(dialog).toHaveTextContent("crm stays in Retiring");
      expect(dialog).toHaveTextContent(
        "The pull request that carries crm's Guardrails rules was closed, so they stay in Retiring. It was moved back.",
      );
      expect(move).toHaveBeenCalledTimes(3);
      expect(move.mock.calls[2][0]).toMatchObject({
        id: "crm",
        data: { environmentId: target.id },
      });
      expect(remove).not.toHaveBeenCalled();
    });

    test("a server that cannot move stops the run before the delete", async () => {
      setPreviews({ crm: carried("crm", "policy"), notes: NOTHING });
      move.mockRejectedValueOnce(new Error("Keep refuses crm."));
      render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
      const user = await pick("Keep");
      await user.click(screen.getByRole("button", { name: "Move and delete" }));
      const dialog = await screen.findByRole("dialog", {
        name: "Deleting Retiring",
      });
      await waitFor(() =>
        expect(dialog).toHaveTextContent("crm stays in Retiring"),
      );
      expect(dialog).toHaveTextContent("Keep refuses crm.");
      expect(dialog).toHaveTextContent("Retiring was not deleted");
      expect(move).toHaveBeenCalledOnce();
      expect(remove).not.toHaveBeenCalled();
      await user.click(footerClose(dialog));
      expect(onClose).toHaveBeenCalledOnce();
    });

    test("a server that moves while its rules could not follow it goes back to them and stops the run before the delete, so a delete tried again moves it again", async () => {
      setPreviews({ crm: carried("crm", "policy"), notes: NOTHING });
      move.mockResolvedValueOnce({
        guardrailsRules: {
          state: "failed",
          reason:
            "crm's Guardrails rules stay in the policy of the environment it left: they could not be moved along.",
        },
      });
      render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
      const user = await pick("Keep");
      await user.click(screen.getByRole("button", { name: "Move and delete" }));
      const dialog = await screen.findByRole("dialog", {
        name: "Deleting Retiring",
      });
      await waitFor(() =>
        expect(dialog).toHaveTextContent("Retiring was not deleted"),
      );
      expect(dialog).toHaveTextContent("crm stays in Retiring");
      expect(dialog).toHaveTextContent(
        "they could not be moved along. It was moved back.",
      );
      expect(move).toHaveBeenCalledTimes(2);
      expect(move.mock.calls[1][0]).toMatchObject({
        id: "crm",
        data: { environmentId: target.id },
      });
      expect(remove).not.toHaveBeenCalled();
    });

    test("a server whose rules could not follow it and that could not be moved back shows where it is, and the delete stops", async () => {
      setPreviews({ crm: carried("crm", "policy"), notes: NOTHING });
      move
        .mockResolvedValueOnce({
          guardrailsRules: {
            state: "failed",
            reason:
              "crm's Guardrails rules stay in the policy of the environment it left: they could not be moved along.",
          },
        })
        .mockRejectedValueOnce(new Error("offline"));
      render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
      const user = await pick("Keep");
      await user.click(screen.getByRole("button", { name: "Move and delete" }));
      const dialog = await screen.findByRole("dialog", {
        name: "Deleting Retiring",
      });
      await waitFor(() =>
        expect(dialog).toHaveTextContent("Retiring was not deleted"),
      );
      expect(dialog).toHaveTextContent("crm moved to Keep");
      expect(dialog).toHaveTextContent("they could not be moved along");
      expect(remove).not.toHaveBeenCalled();
    });
  });
});
