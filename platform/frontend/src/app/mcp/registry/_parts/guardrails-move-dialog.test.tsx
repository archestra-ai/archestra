import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  useServerRulesMovePreview,
  useServerRulesMoveProgress,
} from "@/lib/openappa-github-sync.query";
import {
  GuardrailsMoveDialog,
  type GuardrailsMoveRun,
} from "./guardrails-move-dialog";

vi.mock("@/lib/openappa-github-sync.query", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/openappa-github-sync.query")
  >()),
  useServerRulesMovePreview: vi.fn(),
  useServerRulesMoveProgress: vi.fn(),
}));

type Preview = NonNullable<
  ReturnType<typeof useServerRulesMovePreview>["data"]
>;
type Progress = NonNullable<
  ReturnType<typeof useServerRulesMoveProgress>["data"]
>;

const PULL = {
  number: 7,
  url: "https://github.com/acme/policies/pull/7",
};

/** Explore's policy as the move leaves it, and Launch's as it receives the rule. */
const LEAVES = {
  path: "Policy of Explore",
  change: "changed" as const,
  before: '[[policy.tool]]\nname = "notes__read"\ndelta = {}\n',
  after: "",
  diff: '--- a/Policy of Explore\n+++ b/Policy of Explore\n@@ -1,3 +0,0 @@\n-[[policy.tool]]\n-name = "notes__read"\n-delta = {}\n',
  kind: "policy" as const,
  environment: "Explore",
};
const ARRIVES = {
  path: "Policy of Launch",
  change: "changed" as const,
  before: "# Launch\n",
  after: '# Launch\n[[policy.tool]]\nname = "notes__read"\ndelta = {}\n',
  diff: '--- a/Policy of Launch\n+++ b/Policy of Launch\n@@ -1,1 +1,4 @@\n # Launch\n+[[policy.tool]]\n+name = "notes__read"\n+delta = {}\n',
  kind: "policy" as const,
  environment: "Launch",
};

function found(preview: Preview | null, error?: Error) {
  vi.mocked(useServerRulesMovePreview).mockReturnValue({
    data: preview ?? undefined,
    isError: !!error,
    error: error ?? null,
  } as ReturnType<typeof useServerRulesMovePreview>);
}

function progress(data: Progress | null) {
  vi.mocked(useServerRulesMoveProgress).mockReturnValue({
    data,
    isFetched: true,
  } as ReturnType<typeof useServerRulesMoveProgress>);
}

function show(run: GuardrailsMoveRun = { state: "idle" }) {
  const handlers = {
    onCancel: vi.fn(),
    onConfirm: vi.fn(),
    onDone: vi.fn(),
  };
  const view = render(
    <GuardrailsMoveDialog
      open
      catalogId="cat-1"
      server="notes"
      environmentId="env-launch"
      to="Launch"
      run={run}
      {...handlers}
    />,
  );
  const again = (next: GuardrailsMoveRun) =>
    view.rerender(
      <GuardrailsMoveDialog
        open
        catalogId="cat-1"
        server="notes"
        environmentId="env-launch"
        to="Launch"
        run={next}
        {...handlers}
      />,
    );
  return { ...handlers, again };
}

/** The footer's Close, beside the dialog's own close button of the same name. */
function footerClose() {
  const button = screen
    .getAllByRole("button", { name: "Close" })
    .find((candidate) => candidate.dataset.slot !== "dialog-close");
  if (!button) throw new Error("The footer has no Close button");
  return button;
}

describe("GuardrailsMoveDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    progress(null);
  });

  it("says no rules move with a server that has none of its own, and still moves the server", async () => {
    found({
      from: "Explore",
      to: "Launch",
      delivery: "pull_request",
      outcome: "none",
    });
    const { onConfirm } = show();

    const dialog = screen.getByRole("dialog", {
      name: "Move notes to Launch?",
    });
    expect(dialog).toHaveTextContent(
      "No Guardrails rules will be moved with the server. notes has no own Guardrails rules in Explore environment.",
    );
    await userEvent.click(screen.getByRole("button", { name: "Move server" }));
    expect(onConfirm).toHaveBeenCalledWith();
  });

  it("says a server's own rules stay where it is when the move writes nothing for them", () => {
    found({
      from: "Main",
      to: "Partners",
      delivery: "policy",
      outcome: "none",
      rulesStay: true,
    });
    show();

    expect(screen.getByRole("dialog")).toHaveTextContent(
      "No Guardrails rules will be moved with the server. The Guardrails rules for notes stay in Main environment.",
    );
  });

  it("says the same without Git sync", () => {
    found({
      from: "Explore",
      to: "Launch",
      delivery: "policy",
      outcome: "none",
    });
    show();

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent(
      "No Guardrails rules will be moved with the server. notes has no own Guardrails rules in Explore environment.",
    );
  });

  it("shows what the move writes, file by file, and how it gets there", () => {
    found({
      from: "Explore",
      to: "Launch",
      delivery: "pull_request",
      outcome: "moves",
      documents: [ARRIVES, LEAVES],
    });
    show();

    const dialog = screen.getByRole("dialog", {
      name: "Move notes to Launch?",
    });
    expect(dialog).toHaveTextContent(
      "The Guardrails rules related to notes will change accordingly. Review below.",
    );
    expect(dialog).not.toHaveTextContent("A pull request on the policy");
    expect(dialog).toHaveTextContent("Policy of Launch");
    expect(dialog).toHaveTextContent("Policy of Explore");
    expect(dialog).toHaveTextContent('name = "notes__read"');
    // Without a file of the server's own, nothing is said about self-service.
    expect(dialog).not.toHaveTextContent("self-service");
  });

  it("names each repository file for what it is: an environment's policy, or the server's self-service rules", () => {
    found({
      from: "Explore",
      to: "Main",
      delivery: "pull_request",
      outcome: "moves",
      documents: [
        { ...ARRIVES, path: "appa.toml", environment: "Main" },
        {
          ...ARRIVES,
          path: "mcp/notes.toml",
          change: "added",
          before: "",
          kind: "server_rules",
          environment: "Main",
        },
        {
          ...LEAVES,
          path: "environments/explore/mcp/notes.toml",
          change: "removed",
          kind: "server_rules",
        },
      ],
    });
    show();

    const dialog = screen.getByRole("dialog");
    expect(
      screen.getByRole("heading", { name: "Policy of Main" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", {
        name: "Self-service rules of notes in Main",
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", {
        name: "Self-service rules of notes in Explore",
      }),
    ).toBeVisible();
    expect(dialog).toHaveTextContent(
      "Rules set for notes through self-service are kept in a file of their own, apart from the environment's policy. Each is listed on its own below.",
    );
  });

  it("says a policy the viewer may not read shows the server's rules alone", () => {
    found({
      from: "Explore",
      to: "Launch",
      delivery: "policy",
      outcome: "moves",
      documents: [{ ...ARRIVES, partial: true }, LEAVES],
    });
    show();

    expect(
      screen.getAllByText(
        "Only the rules for notes are shown. You don't have access to the rest of this policy.",
      ),
    ).toHaveLength(1);
  });

  it("asks which rules stand, shows what either answer writes, and moves only once one is chosen", async () => {
    found({
      from: "Explore",
      to: "Launch",
      delivery: "policy",
      outcome: "choice",
      reason: "Launch environment policy already defines guardrails for notes",
      choices: { replace: [ARRIVES, LEAVES], keep: [LEAVES] },
    });
    const { onConfirm } = show();

    const dialog = screen.getByRole("dialog", {
      name: "Launch environment policy already defines guardrails for notes",
    });
    expect(dialog).toHaveTextContent(
      "Choose which rules notes follows in Launch.",
    );
    const move = screen.getByRole("button", { name: "Move server" });
    expect(move).toBeDisabled();
    expect(dialog).not.toHaveTextContent("Policy of Explore");

    await userEvent.click(
      screen.getByRole("radio", { name: "Overwrite Launch's rules" }),
    );
    expect(dialog).toHaveTextContent("Policy of Launch");
    expect(dialog).toHaveTextContent("These changes are saved with the move.");

    await userEvent.click(
      screen.getByRole("radio", { name: "Keep Launch's rules" }),
    );
    expect(dialog).not.toHaveTextContent("Policy of Launch");
    expect(dialog).toHaveTextContent("Policy of Explore");

    await userEvent.click(move);
    expect(onConfirm).toHaveBeenCalledWith("keep");
  });

  it("says why a move is refused, and offers nothing but to close", async () => {
    found({
      from: "Explore",
      to: "Launch",
      delivery: "policy",
      outcome: "refused",
      reason:
        "Its Guardrails rules use the annotator notes.check, and the Guardrails policy of Launch has another one of that name. Rename one of the two first.",
    });
    const { onCancel } = show();

    const dialog = screen.getByRole("dialog", {
      name: "notes can't be moved to Launch",
    });
    expect(dialog).toHaveTextContent("Rename one of the two first.");
    expect(
      screen.queryByRole("button", { name: "Move server" }),
    ).not.toBeInTheDocument();
    await userEvent.click(footerClose());
    expect(onCancel).toHaveBeenCalled();
  });

  it("follows the pull request step by step: opened and waiting for its checks, held with the reason, then merged and applied", async () => {
    found({
      from: "Explore",
      to: "Launch",
      delivery: "pull_request",
      outcome: "moves",
      documents: [ARRIVES, LEAVES],
    });
    const { again, onDone } = show();

    again({ state: "moving" });
    const dialog = screen.getByRole("dialog", {
      name: "Moving notes to Launch",
    });
    expect(dialog).toHaveTextContent("Moving notes to Launch…");
    expect(footerClose()).toBeDisabled();
    expect(dialog).not.toHaveTextContent(
      "You can close this window. Guardrails keep updating in the background",
    );

    // The move came back while the pull request still waits to merge.
    progress({ state: "opened", pullRequest: PULL });
    again({
      state: "moved",
      carried: { state: "pending", pullRequest: PULL },
    });
    expect(dialog).toHaveTextContent("notes moved to Launch");
    expect(within(dialog).getByRole("link", { name: "#7" })).toHaveAttribute(
      "href",
      PULL.url,
    );
    expect(dialog).toHaveTextContent(
      "Waiting for its checks, then it merges by itself",
    );
    expect(dialog).toHaveTextContent(
      "You can close this window. Guardrails keep updating in the background.",
    );

    progress({
      state: "opened",
      pullRequest: PULL,
      held: "a check on it failed: lint",
    });
    again({
      state: "moved",
      carried: { state: "pending", pullRequest: PULL },
    });
    expect(dialog).toHaveTextContent(
      "The pull request did not merge by itself: a check on it failed: lint.",
    );

    progress({ state: "applied", pullRequest: PULL });
    again({
      state: "moved",
      carried: { state: "pending", pullRequest: PULL },
    });
    expect(dialog).toHaveTextContent(
      "Checks passed and the pull request merged",
    );
    expect(dialog).toHaveTextContent(
      "Guardrails rules moved to the policy of Launch",
    );
    expect(dialog).not.toHaveTextContent(
      "You can close this window. Guardrails keep updating in the background",
    );
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(onDone).toHaveBeenCalled();
  });

  it("is not closed by Escape once the move is under way: only its own buttons end it", async () => {
    found({
      from: "Explore",
      to: "Launch",
      delivery: "pull_request",
      outcome: "moves",
      documents: [ARRIVES, LEAVES],
    });
    const { again, onDone, onCancel } = show();
    progress({ state: "opened", pullRequest: PULL });
    again({
      state: "moved",
      carried: { state: "pending", pullRequest: PULL },
    });

    await userEvent.keyboard("{Escape}");
    expect(onDone).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();

    await userEvent.click(footerClose());
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("does not take an earlier move's pull request for this one's", () => {
    found({
      from: "Explore",
      to: "Launch",
      delivery: "pull_request",
      outcome: "moves",
      documents: [ARRIVES, LEAVES],
    });
    // The server's last move was applied through #7.
    progress({ state: "applied", pullRequest: PULL });
    const { again } = show();

    again({ state: "moving" });
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent(
      "Opening the pull request on the policy repository",
    );
    expect(dialog).not.toHaveTextContent("#7");
  });

  it("says the server stays where it is when the move is refused after all", () => {
    found({
      from: "Explore",
      to: "Launch",
      delivery: "policy",
      outcome: "none",
    });
    const { again } = show();

    again({
      state: "failed",
      reason: "An MCP server named notes already exists in Launch.",
    });
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("notes stays in Explore");
    expect(dialog).toHaveTextContent("The server was not moved");
    expect(dialog).toHaveTextContent(
      "An MCP server named notes already exists in Launch.",
    );
  });

  it("says so when it could not read what the move does", () => {
    found(null, new Error("The policy repository could not be read."));
    show();

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Could not check its Guardrails rules");
    expect(dialog).toHaveTextContent(
      "The policy repository could not be read.",
    );
    expect(screen.getByRole("button", { name: "Move server" })).toBeDisabled();
  });
});

describe("GuardrailsMoveDialog: batteries the environment it leaves connects for itself", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    progress(null);
  });

  const moving = (batteries: NonNullable<Preview["batteries"]>): Preview => ({
    from: "Explore",
    to: "Launch",
    delivery: "policy",
    outcome: "none",
    rulesStay: false,
    batteries,
  });

  it("says nothing of batteries for a move that takes none along", () => {
    found(moving([]));
    show();
    expect(screen.queryByRole("region", { name: "Batteries" })).toBeNull();
  });

  it("says the environment it goes to has its own credential, which is not replaced, and offers no choice", async () => {
    found(
      moving([
        {
          battery: "github",
          credentials: ["explore-token"],
          target: "own",
          targetCredentials: ["launch-token"],
          canBring: false,
        },
      ]),
    );
    const { onConfirm } = show();
    const block = screen.getByRole("region", { name: "Batteries" });
    expect(block).toHaveTextContent(
      "Launch connects GitHub with its own credential, launch-token. notes will use it. The credential from Explore is not copied.",
    );
    expect(within(block).queryByRole("radio")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Move server" }));
    expect(onConfirm).toHaveBeenCalledWith();
  });

  it("moves without a credential unless the mover chooses to use the same one where the server goes", async () => {
    found(
      moving([
        {
          battery: "github",
          credentials: ["explore-token"],
          target: "none",
          targetCredentials: [],
          canBring: true,
        },
      ]),
    );
    const { onConfirm } = show();
    const block = screen.getByRole("region", { name: "Batteries" });
    expect(block).toHaveTextContent("Launch does not connect GitHub yet.");
    const leave = within(block).getByRole("radio", {
      name: "Move without a credential",
    });
    expect(leave).toBeChecked();
    expect(leave).toHaveAccessibleDescription(
      "GitHub's basic rules apply in Launch. Lookups stop until someone chooses a credential.",
    );
    const bring = within(block).getByRole("radio", {
      name: "Use explore-token in Launch",
    });
    expect(bring).toHaveAccessibleDescription(
      "The same credential as in Explore. Every server in Launch that uses GitHub will use it.",
    );
    await userEvent.click(screen.getByRole("button", { name: "Move server" }));
    expect(onConfirm).toHaveBeenLastCalledWith();

    await userEvent.click(bring);
    await userEvent.click(screen.getByRole("button", { name: "Move server" }));
    expect(onConfirm).toHaveBeenLastCalledWith(undefined, "bring");
  });

  it("says the server uses the organization's credential where the environment follows it, and still offers its own", () => {
    found(
      moving([
        {
          battery: "github",
          credentials: ["explore-token"],
          target: "organization",
          targetCredentials: ["org-token"],
          canBring: true,
        },
      ]),
    );
    show();
    const block = screen.getByRole("region", { name: "Batteries" });
    expect(block).toHaveTextContent(
      "In Launch, GitHub uses the organization's credential, org-token. notes will use it.",
    );
    expect(
      within(block).getByRole("radio", { name: "Move without a credential" }),
    ).toHaveAccessibleDescription(
      "notes uses the organization's credential in Launch.",
    );
  });

  it("says lookups stop where nobody may bring the credential along", () => {
    found(
      moving([
        {
          battery: "github",
          credentials: ["explore-token"],
          target: "none",
          targetCredentials: [],
          canBring: false,
        },
      ]),
    );
    show();
    const block = screen.getByRole("region", { name: "Batteries" });
    expect(block).toHaveTextContent(
      "Launch does not connect GitHub yet. GitHub's basic rules apply in Launch. Lookups stop until someone chooses a credential for Launch.",
    );
    expect(within(block).queryByRole("radio")).toBeNull();
  });

  it("sends the choice of rules and the choice of credential together", async () => {
    found({
      ...moving([
        {
          battery: "github",
          credentials: ["explore-token"],
          target: "none",
          targetCredentials: [],
          canBring: true,
        },
      ]),
      outcome: "choice",
      reason: "Launch already has rules for notes",
      choices: { replace: [ARRIVES], keep: [LEAVES] },
    });
    const { onConfirm } = show();
    await userEvent.click(
      screen.getByRole("radio", { name: "Keep Launch's rules" }),
    );
    await userEvent.click(
      screen.getByRole("radio", { name: "Use explore-token in Launch" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Move server" }));
    expect(onConfirm).toHaveBeenCalledWith("keep", "bring");
  });
});
