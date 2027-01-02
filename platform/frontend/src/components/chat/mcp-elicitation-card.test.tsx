import { ASK_USER_OTHER_ANSWER_FIELD } from "@archestra/shared";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { preloadResponseMarkdown } from "@/components/ai-elements/response";
import { nextPages } from "@/lib/next-pages";

vi.mock("@/lib/hooks/use-app-name");

// The markdown renderer is a lazy chunk; once loaded it renders in one pass.
beforeAll(() => preloadResponseMarkdown());

import type { AskUserGroupMember } from "./ask-user-outcome";
import { McpElicitationCard } from "./mcp-elicitation-card";
import {
  type ChatMcpElicitationRequest,
  isChoiceElicitationRequest,
} from "./mcp-elicitation-fields";

global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
} as typeof ResizeObserver;

const CONVERSATION_ID = "00000000-0000-4000-8000-000000000100";

describe("finished questions in the new design", () => {
  const renderFinished = (...members: AskUserGroupMember[]) => {
    render(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={members}
        requests={[]}
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );
    return screen
      .getAllByRole("list", { name: "Offered options" })
      .map((list) =>
        within(list)
          .getAllByRole("listitem")
          .map((item) => item.textContent),
      );
  };

  it("reads as a question, its options and the answer as the person's message", () => {
    const offered = renderFinished(
      groupMember(
        "call-1",
        "Who do you mean?",
        { status: "answered", selected: ["Omar"] },
        ["Mark", "Omar"],
      ),
      groupMember(
        "call-2",
        "Which site?",
        { status: "answered", selected: [], text: "The intranet" },
        ["Blog"],
      ),
    );

    expect(offered).toEqual([["Mark", "Omar"], ["Blog"]]);
    expect(
      screen
        .getAllByRole("listitem", { current: true })
        .map((item) => item.textContent),
    ).toEqual(["Omar"]);
    for (const answer of ["Omar", "The intranet"]) {
      const message = screen
        .getAllByText(answer)
        .find((element) => element.closest(".is-user"));
      expect(message).toBeVisible();
    }
  });

  it.each([
    ["dismissed", "Skipped"],
    ["declined", "Declined"],
    ["timed-out", "No answer in time"],
    ["stopped", "Stopped without an answer"],
  ] as const)("says why a %s question has no answer", (status, words) => {
    const offered = renderFinished(
      groupMember("call-1", "Archive it?", { status }, ["Archive", "Leave"]),
    );

    expect(offered).toEqual([["Archive", "Leave"]]);
    expect(screen.getByText(words)).toBeVisible();
    expect(document.querySelector(".is-user")).toBeNull();
  });
});

describe("McpElicitationCard", () => {
  // Finished questions look different in the new design, covered above.
  beforeEach(() => {
    vi.spyOn(nextPages, "isOldDesign", "get").mockReturnValue(true);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers a single question on the click itself, with no Submit, header, tabs or navigation", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn().mockResolvedValue(true);

    render(
      <McpElicitationCard
        requests={[
          singleChoice({
            id: "q-1",
            message: "Accept this change for the rest of this session?",
            options: ["Accept for this session", "Do not accept"],
          }),
        ]}
        onRespond={onRespond}
      />,
    );

    expect(screen.getByTestId("mcp-elicitation-card")).toBeInTheDocument();
    expect(
      screen.getByText("Accept this change for the rest of this session?"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("mcp-elicitation-next"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("mcp-elicitation-back"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("1 of 1", { exact: false }),
    ).not.toBeInTheDocument();

    expect(
      screen.queryByRole("button", { name: "Submit" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Accept for this session" }),
    );

    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(onRespond).toHaveBeenCalledWith({
      id: "q-1",
      action: "accept",
      content: { choice: "Accept for this session" },
    });
  });

  it("shows a link, a command and the agent's line breaks in the question as such, and a link click answers nothing", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn().mockResolvedValue(true);
    const url =
      "https://example.com/agents/agent-1?setup=credentials&keys=MY_TOKEN";

    render(
      <McpElicitationCard
        requests={[
          singleChoice({
            id: "q-1",
            message: `Open ${url} and save the token.\nThen run \`kubectl port-forward pod/web 3000:3000\`.\nDone?`,
            options: ["Done", "Not yet"],
          }),
        ]}
        onRespond={onRespond}
      />,
    );

    const card = screen.getByTestId("mcp-elicitation-card");
    const link = within(card).getByText(url);
    expect(link.closest("[data-streamdown='link']")).not.toBeNull();
    expect(
      within(card).getByText("kubectl port-forward pod/web 3000:3000").tagName,
    ).toBe("CODE");
    expect(card.querySelectorAll("br")).toHaveLength(2);

    await user.click(link);

    expect(onRespond).not.toHaveBeenCalled();
    expect(
      within(card).getByRole("button", { name: "Done" }),
    ).toBeInTheDocument();
  });

  it("asks about the reviewed call as a question, with its arguments beside the approval controls", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn().mockResolvedValue(true);
    const request = openappaReview();

    expect(isChoiceElicitationRequest(request)).toBe(true);
    render(<McpElicitationCard requests={[request]} onRespond={onRespond} />);

    const card = screen.getByTestId("mcp-elicitation-card");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    // The question names the call. It is not laid out as that call's own
    // card: no call status and no Request section.
    expect(card).toHaveTextContent("Run archestra__todo_write?");
    expect(screen.getByText("archestra__todo_write").tagName).toBe("CODE");
    expect(card).toHaveTextContent("It runs only after you approve.");
    expect(screen.queryByText("Approval requested")).not.toBeInTheDocument();
    expect(screen.queryByText("Request")).not.toBeInTheDocument();
    expect(screen.getByText("Arguments")).toBeVisible();
    expect(screen.getByText(/qa-hitl/)).toBeInTheDocument();
    expect(card).not.toHaveTextContent(/\\"/);

    expect(card).not.toHaveTextContent("APPA asks you to rule");
    expect(card).not.toHaveTextContent("What this ruling would cover");
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Submit" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Approve" }));

    expect(onRespond).toHaveBeenCalledExactlyOnceWith({
      id: "review-1",
      action: "accept",
      content: { action: "approve" },
    });
  });

  it("lists what approving also accepts, between the arguments and the decision", () => {
    const coverage = [
      "after this, the agent can't use `archestra__list_skills` or `archestra__load_skill` in this conversation",
      "the readers must be the public audience",
      "other tools may also need approval, decided call by call",
    ];
    render(
      <McpElicitationCard
        requests={[
          openappaReview({
            coverage,
          }),
        ]}
        onRespond={vi.fn()}
      />,
    );

    const card = screen.getByTestId("mcp-elicitation-card");
    expect(card).toHaveTextContent("Approving also accepts:");
    expect(card).toHaveTextContent("the readers must be the public audience");
    expect(card).not.toHaveTextContent("APPA asks you to rule");
    const consequences = screen.getByRole("list", {
      name: "Approval consequences",
    });
    expect(
      within(consequences)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(coverage.map((line) => line.replaceAll("`", "")));
    expect(
      within(consequences)
        .getAllByRole("code")
        .map((code) => code.textContent),
    ).toEqual(["archestra__list_skills", "archestra__load_skill"]);
    // The arguments are always in view: a person approves what they can read.
    const argumentsBlock = screen.getByText(/qa-hitl/);
    const approve = screen.getByRole("button", { name: "Approve" });
    expect(approve).toBeVisible();
    expect(screen.getByRole("button", { name: "Deny" })).toBeVisible();
    const follows = (first: Element, second: Element) =>
      Boolean(
        first.compareDocumentPosition(second) &
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
    expect(follows(argumentsBlock, consequences)).toBe(true);
    expect(follows(consequences, approve)).toBe(true);
  });

  it("shows skill fields and Markdown instructions while retaining the exact copyable request", async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText");
    const onRespond = vi.fn().mockResolvedValue(true);
    const raw = JSON.stringify(
      {
        content:
          "---\nname: example-skill\ndescription: >-\n  Review the complete\n  skill request.\n---\n\n# Review steps\n\nCheck the proposed changes.",
        files: [
          { path: "references/checklist.md", content: "Keep this file." },
        ],
      },
      null,
      4,
    );
    render(
      <McpElicitationCard
        requests={[
          {
            ...openappaReview(),
            reviewedTool: "archestra__create_skill",
            reviewedArguments: raw,
          },
        ]}
        onRespond={onRespond}
      />,
    );

    const definitions = screen.getAllByRole("definition");
    expect(screen.getAllByRole("term").map((term) => term.textContent)).toEqual(
      ["Name", "Description", "Instructions", "Additional arguments"],
    );
    expect(definitions[0]).toHaveTextContent("example-skill");
    expect(definitions[1]).toHaveTextContent(
      "Review the complete skill request.",
    );
    expect(
      within(definitions[2]).getByRole("heading", { name: "Review steps" }),
    ).toBeVisible();
    expect(definitions[3]).toHaveTextContent("references/checklist.md");
    expect(
      screen.queryByRole("button", { name: "Copy original request" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Original request" }));
    await user.click(
      screen.getByRole("button", { name: "Copy original request" }),
    );
    expect(writeText).toHaveBeenCalledWith(raw);
    await user.click(screen.getByRole("button", { name: "Approve" }));
    expect(onRespond).toHaveBeenCalledExactlyOnceWith({
      id: "review-1",
      action: "accept",
      content: { action: "approve" },
    });
  });

  it("keeps a grouped skill review pending when copying the original request", async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText");
    const onRespond = vi.fn().mockResolvedValue(true);
    const raw = JSON.stringify({
      content:
        "---\nname: example-skill\ndescription: Review changes.\n---\nCheck the proposed changes.",
    });
    render(
      <McpElicitationCard
        requests={[
          singleChoice({
            id: "q-visibility",
            message: "Who should see the skill?",
            options: ["Only me", "My team"],
          }),
          {
            ...openappaReview(),
            reviewedTool: "archestra__create_skill",
            reviewedArguments: raw,
          },
        ]}
        onRespond={onRespond}
      />,
    );

    await user.click(screen.getByRole("radio", { name: "Only me" }));
    await user.click(screen.getByTestId("mcp-elicitation-next"));
    await user.click(screen.getByRole("button", { name: "Approve" }));
    expect(screen.getByRole("button", { name: "Submit" })).toBeEnabled();
    expect(onRespond).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Original request" }));
    await user.click(
      screen.getByRole("button", { name: "Copy original request" }),
    );
    expect(writeText).toHaveBeenCalledWith(raw);
    expect(onRespond).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Submit" }));
    expect(onRespond).toHaveBeenCalledTimes(2);
    expect(onRespond).toHaveBeenCalledWith({
      id: "review-1",
      action: "accept",
      content: { action: "approve" },
    });
  });

  it.each([
    { name: "empty", input: {}, expected: "{}" },
    {
      name: "nested",
      input: { filters: { states: ["open", "pending"] }, token: "[redacted]" },
      expected: "[redacted]",
    },
    {
      name: "large",
      input: {
        records: Array.from({ length: 35 }, (_, i) => `Synthetic row ${i + 1}`),
      },
      expected: "Synthetic row 35",
    },
  ])(
    "shows $name reviewed arguments without opening the approval card",
    async ({ input, expected }) => {
      const user = userEvent.setup();
      render(
        <McpElicitationCard
          requests={[
            { ...openappaReview(), reviewedArguments: JSON.stringify(input) },
          ]}
          onRespond={vi.fn()}
        />,
      );
      expect(
        screen.getByRole("region", { name: "Code sample, json" }),
      ).toBeVisible();
      const more = screen.queryByRole("button", {
        name: /Show \d+ more lines/,
      });
      if (more) {
        await user.click(more);
      }
      expect(
        screen.getByRole("region", { name: "Code sample, json" }),
      ).toHaveTextContent(expected);
      expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
    },
  );

  it.each(["approve", "deny"] as const)(
    "submits %s once while saving and removes completed review controls",
    async (decision) => {
      const user = userEvent.setup();
      const saving = deferred<boolean>();
      const onRespond = vi.fn(() => saving.promise);
      const request = openappaReview();
      const { rerender } = render(
        <McpElicitationCard requests={[request]} onRespond={onRespond} />,
      );
      await user.dblClick(
        screen.getByRole("button", {
          name: decision === "approve" ? "Approve" : "Deny",
        }),
      );
      expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Deny" })).toBeDisabled();
      expect(onRespond).toHaveBeenCalledExactlyOnceWith({
        id: request.id,
        action: "accept",
        content: { action: decision },
      });
      await act(async () => saving.resolve(true));
      rerender(<McpElicitationCard requests={[]} onRespond={onRespond} />);
      expect(
        screen.queryByRole("button", { name: "Approve" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Deny" }),
      ).not.toBeInTheDocument();
    },
  );

  it("submits an all-optional multi-choice question with nothing checked", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn().mockResolvedValue(true);

    render(
      <McpElicitationCard
        requests={[
          multiChoice({
            id: "q-1",
            message: "Which steps should run?",
            options: ["Run tests", "Deploy"],
          }),
        ]}
        onRespond={onRespond}
      />,
    );

    const submit = screen.getByRole("button", { name: "Submit" });
    expect(submit).toBeEnabled();
    await user.click(submit);

    expect(onRespond).toHaveBeenCalledWith({
      id: "q-1",
      action: "accept",
      content: { option_0: false, option_1: false },
    });
  });

  it("walks through questions as tabs and submits one answer per question from the last tab", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn().mockResolvedValue(true);

    render(
      <McpElicitationCard
        requests={[
          singleChoice({
            id: "q-visibility",
            header: "Visibility",
            message: "Who should see the app?",
            options: ["Only me", "My team"],
          }),
          singleChoice({
            id: "q-region",
            message: "Where should it run?",
            options: ["EU", "US"],
          }),
        ]}
        onRespond={onRespond}
      />,
    );

    const tabs = screen.getAllByRole("tab");
    expect(screen.getByText("1 of 2", { exact: false })).toBeInTheDocument();
    expect(tabs).toHaveLength(2);
    expect(screen.getByTestId("mcp-elicitation-tab-0")).toHaveTextContent(
      "Visibility",
    );
    // No header: a positional fallback label.
    expect(screen.getByTestId("mcp-elicitation-tab-1")).toHaveTextContent(
      "Question 2",
    );
    expect(screen.getByTestId("mcp-elicitation-tab-0")).toHaveAttribute(
      "aria-selected",
      "true",
    );

    // First tab: navigation only.
    expect(screen.getByTestId("mcp-elicitation-next")).toBeInTheDocument();
    expect(
      screen.queryByTestId("mcp-elicitation-back"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("mcp-elicitation-submit"),
    ).not.toBeInTheDocument();

    // Picking an option only selects it; Next moves on.
    await user.click(screen.getByRole("radio", { name: "My team" }));
    expect(screen.getByTestId("mcp-elicitation-tab-0")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await user.click(screen.getByTestId("mcp-elicitation-next"));
    await waitFor(() =>
      expect(screen.getByTestId("mcp-elicitation-tab-1")).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
    expect(screen.getByTestId("mcp-elicitation-tab-0")).toHaveTextContent(
      "(answered)",
    );
    expect(screen.getByText("Where should it run?")).toBeInTheDocument();
    expect(screen.getByText("2 of 2", { exact: false })).toBeInTheDocument();

    // Last tab: Back and Submit, no Next.
    expect(screen.getByTestId("mcp-elicitation-back")).toBeInTheDocument();
    expect(
      screen.queryByTestId("mcp-elicitation-next"),
    ).not.toBeInTheDocument();
    const submit = screen.getByTestId("mcp-elicitation-submit");
    expect(submit).toBeDisabled();

    // The last tab never auto-advances; the pick just enables Submit.
    await user.click(screen.getByRole("radio", { name: "EU" }));
    expect(submit).toBeEnabled();
    expect(screen.getByTestId("mcp-elicitation-tab-1")).toHaveAttribute(
      "aria-selected",
      "true",
    );

    await user.click(submit);

    expect(onRespond).toHaveBeenCalledTimes(2);
    expect(onRespond).toHaveBeenCalledWith({
      id: "q-visibility",
      action: "accept",
      content: { choice: "My team" },
    });
    expect(onRespond).toHaveBeenCalledWith({
      id: "q-region",
      action: "accept",
      content: { choice: "EU" },
    });
  });

  it("takes a typed Other answer inline without auto-advancing, and sends it on Submit", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn().mockResolvedValue(true);
    const owner = {
      ...singleChoice({
        id: "q-owner",
        header: "Owner",
        message: "Which GitHub account owns the repository?",
        options: ["my-user", "my-org"],
      }),
      requestedSchema: {
        type: "object",
        properties: {
          choice: {
            type: "string",
            title: "Choice",
            enum: ["my-user", "my-org"],
          },
          [ASK_USER_OTHER_ANSWER_FIELD]: {
            type: "string",
            title: "Type something",
          },
        },
        required: [],
      },
    };
    expect(isChoiceElicitationRequest(owner)).toBe(true);

    render(
      <McpElicitationCard
        requests={[
          owner,
          singleChoice({
            id: "q-name",
            message: "Repository name?",
            options: ["openappa-policy", "guardrails"],
          }),
        ]}
        onRespond={onRespond}
      />,
    );

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("textbox", { name: "Type something" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: "Type something" }));
    expect(
      screen.getByRole("textbox", { name: "Type something" }),
    ).toHaveFocus();
    await user.keyboard("acme");
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(screen.getByTestId("mcp-elicitation-tab-0")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByTestId("mcp-elicitation-tab-0")).toHaveTextContent(
      "(answered)",
    );

    await user.click(screen.getByTestId("mcp-elicitation-next"));
    await user.click(screen.getByRole("radio", { name: "guardrails" }));
    await user.click(screen.getByTestId("mcp-elicitation-submit"));

    expect(onRespond).toHaveBeenCalledWith({
      id: "q-owner",
      action: "accept",
      content: { choice: "", [ASK_USER_OTHER_ANSWER_FIELD]: "acme" },
    });
    expect(onRespond).toHaveBeenCalledWith({
      id: "q-name",
      action: "accept",
      content: { choice: "guardrails" },
    });
  });

  it("stays on the question when the user types right after clicking an option", async () => {
    const user = userEvent.setup();
    render(
      <McpElicitationCard
        requests={[
          withOther(
            singleChoice({
              id: "q-owner",
              header: "Owner",
              message: "Owner?",
              options: ["my-user", "my-org"],
            }),
          ),
          singleChoice({
            id: "q-name",
            message: "Repository name?",
            options: ["openappa-policy", "guardrails"],
          }),
        ]}
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );

    await user.click(screen.getByRole("radio", { name: "my-org" }));
    await user.click(screen.getByRole("radio", { name: "Type something" }));
    await user.type(
      screen.getByRole("textbox", { name: "Type something" }),
      "a",
    );
    await new Promise((resolve) => setTimeout(resolve, 400));

    expect(screen.getByTestId("mcp-elicitation-tab-0")).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("sends checked options with typed Other text, and drops the text once Other is unchecked", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn().mockResolvedValue(true);
    render(
      <McpElicitationCard
        requests={[
          withOther(
            multiChoice({
              id: "q-steps",
              message: "Which steps should run?",
              options: ["Run tests", "Deploy"],
            }),
          ),
        ]}
        onRespond={onRespond}
      />,
    );

    await user.click(screen.getByRole("checkbox", { name: "Run tests" }));
    await user.click(screen.getByRole("checkbox", { name: "Type something" }));
    await user.type(
      screen.getByRole("textbox", { name: "Type something" }),
      "lint",
    );
    await user.click(screen.getByRole("checkbox", { name: "Type something" }));
    expect(
      screen.queryByRole("textbox", { name: "Type something" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: "Type something" }));
    await user.type(
      screen.getByRole("textbox", { name: "Type something" }),
      "build",
    );
    await user.click(screen.getByRole("button", { name: "Submit" }));

    expect(onRespond).toHaveBeenCalledExactlyOnceWith({
      id: "q-steps",
      action: "accept",
      content: {
        option_0: true,
        option_1: false,
        [ASK_USER_OTHER_ANSWER_FIELD]: "build",
      },
    });
  });

  it("keeps an enum and an independent optional text field off the inline card", () => {
    const request: ChatMcpElicitationRequest = {
      ...singleChoice({
        id: "q-deploy",
        message: "Deploy where?",
        options: ["staging", "production"],
      }),
      toolName: "deployer__deploy",
      requestedSchema: {
        type: "object",
        properties: {
          environment: { type: "string", enum: ["staging", "production"] },
          comment: { type: "string", title: "Comment" },
        },
        required: ["environment"],
      },
    };

    expect(isChoiceElicitationRequest(request)).toBe(false);
  });

  it("leaves a lone question's typed answer to the chat composer", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn().mockResolvedValue(true);
    render(
      <McpElicitationCard
        requests={[
          {
            ...singleChoice({
              id: "q-owner",
              message: "Owner?",
              options: ["my-user", "my-org"],
            }),
            requestedSchema: {
              type: "object",
              properties: {
                choice: { type: "string", enum: ["my-user", "my-org"] },
                [ASK_USER_OTHER_ANSWER_FIELD]: {
                  type: "string",
                  title: "Type something",
                },
              },
              required: [],
            },
          },
        ]}
        onRespond={onRespond}
      />,
    );

    expect(
      screen.queryByRole("button", { name: /Type something/ }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "my-org" }));

    expect(onRespond).toHaveBeenCalledExactlyOnceWith({
      id: "q-owner",
      action: "accept",
      content: { choice: "my-org", [ASK_USER_OTHER_ANSWER_FIELD]: "" },
    });
  });

  it("hands a lone question's Type something to the chat composer", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn().mockResolvedValue(true);
    const onTypeAnswer = vi.fn();
    render(
      <McpElicitationCard
        requests={[
          {
            ...singleChoice({
              id: "q-owner",
              message: "Owner?",
              options: ["my-user", "my-org"],
            }),
            requestedSchema: {
              type: "object",
              properties: {
                choice: { type: "string", enum: ["my-user", "my-org"] },
                [ASK_USER_OTHER_ANSWER_FIELD]: {
                  type: "string",
                  title: "Type something",
                },
              },
              required: [],
            },
          },
        ]}
        onRespond={onRespond}
        onTypeAnswer={onTypeAnswer}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Type something/ }));

    expect(onTypeAnswer).toHaveBeenCalledOnce();
    expect(onRespond).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Type your answer below/ }),
    ).toHaveAttribute("aria-expanded", "true");
  });

  it("shows only navigation in the footer of every tab but the last", async () => {
    const user = userEvent.setup();

    render(
      <McpElicitationCard
        requests={[
          singleChoice({ id: "q-1", message: "First?", options: ["A", "B"] }),
          singleChoice({ id: "q-2", message: "Second?", options: ["C", "D"] }),
          singleChoice({ id: "q-3", message: "Third?", options: ["E", "F"] }),
        ]}
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );
    const footerButtons = () =>
      within(screen.getByTestId("mcp-elicitation-footer"))
        .getAllByRole("button")
        .map((button) => button.textContent);

    expect(footerButtons()).toEqual(["Next"]);
    await user.click(screen.getByTestId("mcp-elicitation-next"));
    expect(footerButtons()).toEqual(["Back", "Next"]);
    await user.click(screen.getByTestId("mcp-elicitation-next"));
    expect(footerButtons()).toEqual(["Back", "Submit"]);
  });

  it("stays on the tab when an option is picked, until Next is clicked", async () => {
    const user = userEvent.setup();

    render(
      <McpElicitationCard
        requests={[
          singleChoice({ id: "q-1", message: "First?", options: ["A", "B"] }),
          singleChoice({ id: "q-2", message: "Second?", options: ["C", "D"] }),
        ]}
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );

    await user.click(screen.getByRole("radio", { name: "A" }));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(screen.getByText("First?")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "A" })).toBeChecked();

    await user.click(screen.getByTestId("mcp-elicitation-next"));
    expect(screen.getByTestId("mcp-elicitation-tab-1")).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("names each question's options after the question itself", async () => {
    const user = userEvent.setup();

    render(
      <McpElicitationCard
        requests={[
          singleChoice({
            id: "q-1",
            header: "Region",
            message: "Where should it run?",
            options: ["EU", "US"],
          }),
          multiChoice({
            id: "q-2",
            message: "Which steps should run?",
            options: ["Run tests", "Deploy"],
          }),
        ]}
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );

    // Not the schema's generic "Choice" title, which every question shares.
    expect(
      screen.getByRole("radiogroup", { name: "Where should it run?" }),
    ).toBeInTheDocument();
    await user.click(screen.getByTestId("mcp-elicitation-next"));
    expect(
      within(
        screen.getByRole("group", { name: "Which steps should run?" }),
      ).getAllByRole("checkbox"),
    ).toHaveLength(2);
  });

  it("shows the neighbouring tab, with focus kept in the card, when the shown question leaves", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn().mockResolvedValue(true);
    const first = singleChoice({
      id: "q-1",
      message: "First?",
      options: ["A", "B"],
    });
    const second = singleChoice({
      id: "q-2",
      message: "Second?",
      options: ["C", "D"],
    });
    const third = singleChoice({
      id: "q-3",
      message: "Third?",
      options: ["E", "F"],
    });

    const { rerender } = render(
      <McpElicitationCard
        requests={[first, second, third]}
        onRespond={onRespond}
      />,
    );
    await user.click(screen.getByTestId("mcp-elicitation-tab-2"));
    await user.click(screen.getByRole("radio", { name: "E" }));
    expect(screen.getByRole("radio", { name: "E" })).toHaveFocus();

    // The third question times out (or is answered from another client).
    rerender(
      <McpElicitationCard requests={[first, second]} onRespond={onRespond} />,
    );

    expect(screen.getByTestId("mcp-elicitation-tab-1")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByText("Second?")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("tabpanel")).toHaveFocus());
  });

  it("keeps Submit disabled while an earlier tab is unanswered", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn().mockResolvedValue(true);

    render(
      <McpElicitationCard
        requests={[
          singleChoice({ id: "q-1", message: "First?", options: ["A", "B"] }),
          singleChoice({ id: "q-2", message: "Second?", options: ["C", "D"] }),
        ]}
        onRespond={onRespond}
      />,
    );

    // Skip the first question with Next.
    await user.click(screen.getByTestId("mcp-elicitation-next"));
    await user.click(screen.getByRole("radio", { name: "C" }));
    expect(screen.getByTestId("mcp-elicitation-submit")).toBeDisabled();

    await user.click(screen.getByTestId("mcp-elicitation-back"));
    expect(screen.getByText("First?")).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: "A" }));
    await user.click(screen.getByTestId("mcp-elicitation-next"));
    await waitFor(() =>
      expect(screen.getByTestId("mcp-elicitation-submit")).toBeEnabled(),
    );
    expect(onRespond).not.toHaveBeenCalled();
  });

  it("does not auto-advance from a multi-choice tab; Next moves on", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

    render(
      <McpElicitationCard
        requests={[
          multiChoice({
            id: "q-1",
            message: "Which steps should run?",
            options: ["Run tests", "Deploy"],
          }),
          singleChoice({ id: "q-2", message: "Where?", options: ["EU", "US"] }),
        ]}
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );

    await user.click(screen.getByRole("checkbox", { name: "Run tests" }));
    // Longer than the auto-advance delay.
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(screen.getByTestId("mcp-elicitation-tab-0")).toHaveAttribute(
      "aria-selected",
      "true",
    );

    await user.click(screen.getByTestId("mcp-elicitation-next"));
    expect(screen.getByTestId("mcp-elicitation-tab-1")).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("switches questions by clicking a tab", async () => {
    const user = userEvent.setup();

    render(
      <McpElicitationCard
        requests={[
          singleChoice({ id: "q-1", message: "First?", options: ["A", "B"] }),
          singleChoice({ id: "q-2", message: "Second?", options: ["C", "D"] }),
          singleChoice({ id: "q-3", message: "Third?", options: ["E", "F"] }),
        ]}
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );

    await user.click(screen.getByTestId("mcp-elicitation-tab-2"));
    expect(screen.getByText("Third?")).toBeInTheDocument();
    expect(screen.getByTestId("mcp-elicitation-submit")).toBeInTheDocument();
  });

  it("confirms a keyboard pick with Enter instead of advancing on arrow keys", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

    render(
      <McpElicitationCard
        requests={[
          singleChoice({ id: "q-1", message: "First?", options: ["A", "B"] }),
          singleChoice({ id: "q-2", message: "Second?", options: ["C", "D"] }),
        ]}
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );

    const panel = screen.getByRole("tabpanel");
    within(panel).getByRole("radio", { name: "A" }).focus();
    await user.keyboard("[Space]");
    // Radix selects on its deferred focus move while the arrow is still held.
    await user.keyboard("{ArrowDown>}");
    await act(() => vi.advanceTimersByTimeAsync(20));
    await user.keyboard("{/ArrowDown}");
    expect(within(panel).getByRole("radio", { name: "B" })).toBeChecked();
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(screen.getByText("First?")).toBeInTheDocument();

    await user.keyboard("[Enter]");
    expect(screen.getByText("Second?")).toBeInTheDocument();
  });

  it("appends a question that arrives later without losing picks or the active tab", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn().mockResolvedValue(true);
    const first = singleChoice({
      id: "q-1",
      message: "First?",
      options: ["A", "B"],
    });
    const second = singleChoice({
      id: "q-2",
      message: "Second?",
      options: ["C", "D"],
    });

    const { rerender } = render(
      <McpElicitationCard requests={[first, second]} onRespond={onRespond} />,
    );

    await user.click(screen.getByRole("radio", { name: "B" }));
    await user.click(screen.getByTestId("mcp-elicitation-next"));
    await waitFor(() =>
      expect(screen.getByText("Second?")).toBeInTheDocument(),
    );

    rerender(
      <McpElicitationCard
        requests={[
          first,
          second,
          singleChoice({ id: "q-3", message: "Third?", options: ["E", "F"] }),
        ]}
        onRespond={onRespond}
      />,
    );

    expect(screen.getAllByRole("tab")).toHaveLength(3);
    expect(screen.getByTestId("mcp-elicitation-tab-1")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    // The second tab is no longer the last one.
    expect(screen.getByTestId("mcp-elicitation-next")).toBeInTheDocument();

    await user.click(screen.getByTestId("mcp-elicitation-tab-0"));
    expect(screen.getByRole("radio", { name: "B" })).toBeChecked();
  });

  it("keeps a question whose answer failed, with its pick, after the others leave", async () => {
    const user = userEvent.setup();
    const first = singleChoice({
      id: "q-1",
      message: "First?",
      options: ["A", "B"],
    });
    const second = singleChoice({
      id: "q-2",
      message: "Second?",
      options: ["C", "D"],
    });
    // The parent drops each question once its answer lands; q-2's fails.
    const onRespond = vi.fn().mockResolvedValue(true);

    const { rerender } = render(
      <McpElicitationCard requests={[first, second]} onRespond={onRespond} />,
    );

    await user.click(screen.getByRole("radio", { name: "A" }));
    await user.click(screen.getByTestId("mcp-elicitation-next"));
    await waitFor(() =>
      expect(screen.getByText("Second?")).toBeInTheDocument(),
    );
    await user.click(screen.getByRole("radio", { name: "D" }));
    await user.click(screen.getByTestId("mcp-elicitation-submit"));
    expect(onRespond).toHaveBeenCalledTimes(2);

    rerender(<McpElicitationCard requests={[second]} onRespond={onRespond} />);

    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "D" }));
    expect(onRespond).toHaveBeenLastCalledWith({
      id: "q-2",
      action: "accept",
      content: { choice: "D" },
    });
  });

  it("keeps one group container through acknowledgement and the final summary", async () => {
    const first = singleChoice({
      id: "q-1",
      toolCallId: "call-1",
      message: "Pick a color",
      options: ["Blue", "Green"],
    });
    const second = singleChoice({
      id: "q-2",
      toolCallId: "call-2",
      message: "Pick a fruit",
      options: ["Apple", "Pear"],
    });
    const { rerender } = render(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[
          groupMember("call-1", "Pick a color", { status: "waiting" }),
          groupMember("call-2", "Pick a fruit", { status: "waiting" }),
        ]}
        requests={[first, second]}
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );

    rerender(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[
          groupMember("call-1", "Pick a color", {
            status: "answered",
            selected: ["Blue"],
          }),
          groupMember("call-2", "Pick a fruit", { status: "waiting" }),
        ]}
        requests={[]}
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );

    expect(screen.getByText("Waiting for answers...")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Apple" })).toBeDisabled();

    rerender(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[
          groupMember("call-1", "Pick a color", {
            status: "answered",
            selected: ["Blue"],
          }),
          groupMember("call-2", "Pick a fruit", {
            status: "answered",
            selected: ["Apple"],
          }),
        ]}
        requests={[]}
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );

    expect(screen.getByTestId("ask-user-tool-group")).toHaveAttribute(
      "data-state",
      "settled",
    );
    expect(screen.getByRole("list", { name: "Answers" })).toHaveTextContent(
      "Pick a colorBluePick a fruitApple",
    );
    expect(screen.queryByRole("button", { name: "Blue" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Apple" })).toBeNull();
  });

  it("keeps a lone question's option buttons while its answer is on its way", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn().mockResolvedValue(true);
    const question = singleChoice({
      id: "q-1",
      toolCallId: "call-1",
      message: "Pick a city",
      options: ["Lima", "Oslo"],
    });
    const { rerender } = render(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[groupMember("call-1", "Pick a city", { status: "waiting" })]}
        requests={[question]}
        onRespond={onRespond}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Lima" }));
    expect(onRespond).toHaveBeenCalledTimes(1);

    // The answer is accepted, so the request leaves; the call's result has
    // not arrived yet.
    rerender(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[groupMember("call-1", "Pick a city", { status: "waiting" })]}
        requests={[]}
        onRespond={onRespond}
      />,
    );

    // The options stay the buttons they were, not a radio list.
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Lima" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Oslo" })).toBeDisabled();

    rerender(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[
          groupMember("call-1", "Pick a city", {
            status: "answered",
            selected: ["Lima"],
          }),
        ]}
        requests={[]}
        onRespond={onRespond}
      />,
    );
    expect(screen.getByTestId("ask-user-tool-group")).toHaveAttribute(
      "data-state",
      "settled",
    );
  });

  it("orders tabs by members even when requests arrive in reverse order", async () => {
    const user = userEvent.setup();
    const first = singleChoice({
      id: "q-1",
      toolCallId: "call-1",
      header: "Visibility",
      message: "Who should see this?",
      options: ["Only me", "Team"],
    });
    const second = singleChoice({
      id: "q-2",
      toolCallId: "call-2",
      header: "Deploy",
      message: "Where should we deploy?",
      options: ["Staging", "Production"],
    });

    render(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[
          groupMember("call-1", "Who should see this?", { status: "waiting" }),
          groupMember("call-2", "Where should we deploy?", {
            status: "waiting",
          }),
        ]}
        requests={[second, first]}
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );

    expect(screen.getByTestId("mcp-elicitation-tab-0")).toHaveTextContent(
      "Visibility",
    );
    expect(screen.getByTestId("mcp-elicitation-tab-1")).toHaveTextContent(
      "Deploy",
    );
    expect(screen.getByRole("radio", { name: "Only me" })).toBeInTheDocument();
    expect(
      screen.queryByRole("radio", { name: "Staging" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("radio", { name: "Only me" }));
    await user.click(screen.getByTestId("mcp-elicitation-next"));
    await waitFor(() => {
      expect(
        screen.getByRole("radio", { name: "Staging" }),
      ).toBeInTheDocument();
    });
  });

  it("holds submitted tabs until every streamed result arrives", async () => {
    const user = userEvent.setup();
    const first = singleChoice({
      id: "q-1",
      toolCallId: "call-1",
      message: "Pick a color",
      options: ["Blue", "Green"],
    });
    const second = singleChoice({
      id: "q-2",
      toolCallId: "call-2",
      message: "Pick a fruit",
      options: ["Apple", "Pear"],
    });
    const firstResponse = deferred<boolean>();
    const secondResponse = deferred<boolean>();
    const onRespond = vi
      .fn()
      .mockReturnValueOnce(firstResponse.promise)
      .mockReturnValueOnce(secondResponse.promise);
    const { rerender } = render(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[
          groupMember("call-1", "Pick a color", { status: "waiting" }),
          groupMember("call-2", "Pick a fruit", { status: "waiting" }),
        ]}
        requests={[first, second]}
        onRespond={onRespond}
      />,
    );

    await user.click(screen.getByRole("radio", { name: "Blue" }));
    await user.click(screen.getByTestId("mcp-elicitation-next"));
    await waitFor(() =>
      expect(screen.getByText("Pick a fruit")).toBeInTheDocument(),
    );
    await user.click(screen.getByRole("radio", { name: "Apple" }));
    await user.click(screen.getByRole("button", { name: "Submit" }));

    expect(screen.getByText("Saving answers...")).toBeInTheDocument();
    expect(screen.getAllByRole("tab")).toHaveLength(2);

    rerender(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[
          groupMember("call-1", "Pick a color", {
            status: "answered",
            selected: ["Blue"],
          }),
          groupMember("call-2", "Pick a fruit", { status: "waiting" }),
        ]}
        requests={[]}
        onRespond={onRespond}
      />,
    );

    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(
      screen.queryByRole("list", { name: "Saved answers" }),
    ).not.toBeInTheDocument();

    await act(async () => {
      firstResponse.resolve(true);
      secondResponse.resolve(true);
      await Promise.all([firstResponse.promise, secondResponse.promise]);
    });

    expect(
      screen.getByText("Waiting for answer results..."),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(
      screen.queryByRole("list", { name: "Saved answers" }),
    ).not.toBeInTheDocument();

    rerender(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[
          groupMember("call-1", "Pick a color", {
            status: "answered",
            selected: ["Blue"],
          }),
          groupMember("call-2", "Pick a fruit", {
            status: "answered",
            selected: ["Apple"],
          }),
        ]}
        requests={[]}
        onRespond={onRespond}
      />,
    );

    expect(screen.getByRole("list", { name: "Answers" })).toHaveTextContent(
      "Pick a colorBluePick a fruitApple",
    );
  });

  it("settles a stopped group as no answer only after it had pending requests", () => {
    const request = singleChoice({
      id: "q-1",
      toolCallId: "call-1",
      message: "Pick a color",
      options: ["Blue", "Green"],
    });
    const { rerender } = render(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[groupMember("call-1", "Pick a color", { status: "waiting" })]}
        requests={[request]}
        terminalIncomplete
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );

    expect(screen.getByRole("button", { name: "Blue" })).toBeEnabled();

    rerender(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[groupMember("call-1", "Pick a color", { status: "waiting" })]}
        requests={[]}
        terminalIncomplete
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );

    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Answers" })).toHaveTextContent(
      "Pick a colorStopped without an answer",
    );

    rerender(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[groupMember("call-1", "Pick a color", { status: "waiting" })]}
        requests={[]}
        terminalIncomplete={false}
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Answers" })).toHaveTextContent(
      "Stopped without an answer",
    );
  });

  it("marks a typed answer apart from a picked option", () => {
    render(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[
          groupMember("call-1", "Pick a color", {
            status: "answered",
            selected: ["Blue"],
          }),
          groupMember("call-2", "Which site?", {
            status: "answered",
            selected: [],
            text: "Google",
          }),
        ]}
        requests={[]}
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );

    const [picked, typed] = within(
      screen.getByRole("list", { name: "Answers" }),
    ).getAllByRole("listitem");
    expect(picked).toHaveTextContent("Pick a colorBlue");
    expect(picked).not.toHaveTextContent("Typed answer");
    expect(typed).toHaveTextContent("Which site?GoogleTyped answer");
  });

  it("marks multi-select answers with custom text as typed", () => {
    render(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[
          groupMember(
            "call-1",
            "Which checks should run?",
            { status: "answered", selected: ["Run tests"], text: "lint" },
            ["Run tests", "Type check"],
          ),
        ]}
        requests={[]}
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );

    const [item] = within(
      screen.getByRole("list", { name: "Answers" }),
    ).getAllByRole("listitem");
    expect(item).toHaveTextContent(
      "Which checks should run?Run tests, lintTyped answer",
    );
    expect(
      screen.queryByRole("button", { name: /Show .* option/i }),
    ).not.toBeInTheDocument();
  });

  it("omits offered options under an already-answered question", () => {
    render(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[
          groupMember(
            "call-1",
            "Stricter or looser?",
            { status: "answered", selected: ["Stricter"] },
            ["Stricter", "Looser"],
          ),
        ]}
        requests={[]}
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );

    const [item] = within(
      screen.getByRole("list", { name: "Answers" }),
    ).getAllByRole("listitem");
    expect(item).toHaveTextContent("Stricter or looser?Stricter");
    expect(
      screen.queryByRole("button", { name: /Show .* option/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("list", { name: "Offered options" }),
    ).not.toBeInTheDocument();
  });

  it("shows a settled approval answer under its question, not as a button", () => {
    render(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[
          groupMember(
            "call-1",
            "Apply this policy?",
            { status: "answered", selected: ["Approve"] },
            ["Approve", "Not now"],
          ),
        ]}
        requests={[]}
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );

    const [item] = within(
      screen.getByRole("list", { name: "Answers" }),
    ).getAllByRole("listitem");
    // The answer reads as part of the question's own row without redundant
    // option toggles or a button-like pill after it.
    expect(item).toHaveTextContent("Apply this policy?Approve");
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Show 2 options" })).toBeNull();
  });

  it("shows an unanswered outcome with the options it was offered", async () => {
    const user = userEvent.setup();
    render(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[
          groupMember("call-1", "Apply this policy?", { status: "dismissed" }, [
            "Approve",
            "Not now",
          ]),
        ]}
        requests={[]}
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );

    expect(screen.getByRole("list", { name: "Answers" })).toHaveTextContent(
      "Apply this policy?DismissedShow 2 options",
    );
    await user.click(screen.getByRole("button", { name: "Show 2 options" }));
    for (const option of within(
      screen.getByRole("list", { name: "Offered options" }),
    ).getAllByRole("listitem")) {
      expect(option).not.toHaveAttribute("aria-current");
    }
    expect(screen.getByRole("button", { name: "Hide options" })).toBeVisible();
  });

  it("folds a long answered question until the user expands it", async () => {
    const user = userEvent.setup();
    const longQuestion = `${"It is late on a Friday and prod is down. ".repeat(8)}What do you do first?`;
    render(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[
          groupMember("call-1", longQuestion, {
            status: "answered",
            selected: ["Roll back"],
          }),
          groupMember("call-2", "Pick a color", {
            status: "answered",
            selected: ["Blue"],
          }),
        ]}
        requests={[]}
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );

    // Only the long question offers to expand.
    const toggle = screen.getByRole("button", { name: "Show full question" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    await user.click(toggle);

    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("does not fabricate a stopped result for an initial replay gap", () => {
    render(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[groupMember("call-1", "Pick a color", { status: "waiting" })]}
        requests={[]}
        terminalIncomplete
        onRespond={vi.fn().mockResolvedValue(true)}
      />,
    );

    expect(screen.queryByTestId("ask-user-tool-group")).not.toBeInTheDocument();
  });

  it("retries only the failed member after another response is saved", async () => {
    const user = userEvent.setup();
    const first = singleChoice({
      id: "q-1",
      toolCallId: "call-1",
      message: "Pick a color",
      options: ["Blue", "Green"],
    });
    const second = singleChoice({
      id: "q-2",
      toolCallId: "call-2",
      message: "Pick a fruit",
      options: ["Apple", "Pear"],
    });
    const onRespond = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const { rerender } = render(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[
          groupMember("call-1", "Pick a color", { status: "waiting" }),
          groupMember("call-2", "Pick a fruit", { status: "waiting" }),
        ]}
        requests={[first, second]}
        onRespond={onRespond}
      />,
    );

    await user.click(screen.getByRole("radio", { name: "Blue" }));
    await user.click(screen.getByTestId("mcp-elicitation-next"));
    await waitFor(() =>
      expect(screen.getByText("Pick a fruit")).toBeInTheDocument(),
    );
    await user.click(screen.getByRole("radio", { name: "Apple" }));
    await user.click(screen.getByRole("button", { name: "Submit" }));
    expect(onRespond).toHaveBeenCalledTimes(2);

    rerender(
      <McpElicitationCard
        groupId="assistant-1-ask-user-1"
        members={[
          groupMember("call-1", "Pick a color", {
            status: "answered",
            selected: ["Blue"],
          }),
          groupMember("call-2", "Pick a fruit", { status: "waiting" }),
        ]}
        requests={[second]}
        onRespond={onRespond}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Apple" }));
    expect(onRespond).toHaveBeenLastCalledWith({
      id: "q-2",
      action: "accept",
      content: { choice: "Apple" },
    });
  });
});

function withOther(
  request: ChatMcpElicitationRequest,
): ChatMcpElicitationRequest {
  const schema = request.requestedSchema as {
    properties: Record<string, unknown>;
  };
  return {
    ...request,
    requestedSchema: {
      type: "object",
      properties: {
        ...schema.properties,
        [ASK_USER_OTHER_ANSWER_FIELD]: {
          type: "string",
          title: "Type something",
        },
      },
      required: [],
    },
  };
}

function singleChoice(params: {
  id: string;
  message: string;
  options: string[];
  header?: string;
  toolCallId?: string;
}): ChatMcpElicitationRequest {
  return {
    id: params.id,
    conversationId: CONVERSATION_ID,
    toolName: "archestra__ask_user",
    message: params.message,
    mode: "form",
    header: params.header,
    toolCallId: params.toolCallId,
    requestedSchema: {
      type: "object",
      properties: {
        choice: { type: "string", title: "Choice", enum: params.options },
      },
      required: ["choice"],
    },
  };
}

function openappaReview(params?: {
  coverage?: string[];
}): ChatMcpElicitationRequest {
  return {
    id: "review-1",
    conversationId: CONVERSATION_ID,
    toolName: "archestra__execute_remedy_plan",
    message: 'APPA asks you to rule as the authority "operator".',
    mode: "form",
    kind: "openappa_review",
    reviewedTool: "archestra__todo_write",
    reviewedArguments:
      '{"todos":"[{\\"id\\":1,\\"content\\":\\"qa-hitl\\",\\"status\\":\\"pending\\"}]"}',
    reviewedCoverage: params?.coverage ?? [],
    requestedSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          title: "Action",
          enum: ["approve", "deny"],
        },
      },
      required: ["action"],
    },
  };
}

function groupMember(
  toolCallId: string,
  question: string,
  outcome: AskUserGroupMember["outcome"],
  options: string[] = [],
): AskUserGroupMember {
  return { toolCallId, question, options, outcome };
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function multiChoice(params: {
  id: string;
  message: string;
  options: string[];
}): ChatMcpElicitationRequest {
  return {
    id: params.id,
    conversationId: CONVERSATION_ID,
    toolName: "archestra__ask_user",
    message: params.message,
    mode: "form",
    requestedSchema: {
      type: "object",
      properties: Object.fromEntries(
        params.options.map((label, index) => [
          `option_${index}`,
          { type: "boolean", title: label, default: false },
        ]),
      ),
    },
  };
}
