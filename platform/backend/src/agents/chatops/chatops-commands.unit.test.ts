import { describe, expect, test } from "vitest";
import {
  buildChatOpsCommandBlock,
  chatOpsCommandName,
  type ChatOpsSkillCommand,
  filterChatOpsCommands,
  describeCommandRefusal,
  formatChatOpsCommandHelp,
  parseChatOpsCommand,
} from "./chatops-commands";

/** How many skills one help reply lists. */
const CHATOPS_HELP_LIMIT = 15;

function command(
  overrides: Partial<ChatOpsSkillCommand> = {},
): ChatOpsSkillCommand {
  return {
    name: "pr-review",
    description: "Review a pull request",
    ...overrides,
  };
}

describe("parseChatOpsCommand", () => {
  test.each([
    [
      "review https://example.com/pull/4",
      "review",
      "https://example.com/pull/4",
    ],
    [
      "  Investigate  checkout-api   production ",
      "investigate",
      "checkout-api   production",
    ],
    ["/summarize", "summarize", ""],
    ["help?", "help", ""],
    ["summarize.", "summarize", ""],
    ["review\nthe second line", "review", "the second line"],
  ])("%j is the %s command", (text, name, args) => {
    expect(parseChatOpsCommand(text)).toEqual({ name, args });
  });

  test.each(["", "   ", "what's up", "https://example.com", "review. this"])(
    "%j does not start with a command name",
    (text) => {
      expect(parseChatOpsCommand(text)).toBeNull();
    },
  );

  test("a name longer than a command can be is not one", () => {
    expect(parseChatOpsCommand(`${"a".repeat(65)} now`)).toBeNull();
  });
});

describe("chatOpsCommandName", () => {
  test.each([
    ["pr-review", "pr-review"],
    ["Build App", "build-app"],
    ["Archestra Platform Operations", "archestra-platform-operations"],
    ["  What's new?  ", "what-s-new"],
  ])("%j is typed as %s", (skillName, command) => {
    expect(chatOpsCommandName(skillName)).toBe(command);
  });
});

describe("formatChatOpsCommandHelp", () => {
  const commands = [
    command(),
    command({
      name: "handoff",
      description: "Write a handoff note\nfor the next on-call",
    }),
  ];
  const usage =
    "Mention me with a command, for example `@Ops Helper pr-review`. What you write after it is its input.";

  test("lists each skill with what it does, in Slack's markup", () => {
    expect(
      formatChatOpsCommandHelp({
        commands,
        botName: "Ops Helper",
        slack: true,
      }),
    ).toBe(
      [
        "*Commands*",
        "• `pr-review` — Review a pull request",
        "• `handoff` — Write a handoff note",
        "",
        usage,
      ].join("\n"),
    );
  });

  test("uses Markdown, with the list in its own paragraph, for MS Teams", () => {
    expect(
      formatChatOpsCommandHelp({
        commands,
        botName: "Ops Helper",
        slack: false,
      }),
    ).toBe(
      [
        "**Commands**",
        "",
        "- `pr-review` — Review a pull request",
        "- `handoff` — Write a handoff note",
        "",
        usage,
      ].join("\n"),
    );
  });

  test("stops at a page of skills and says how to narrow the rest", () => {
    const many = Array.from({ length: CHATOPS_HELP_LIMIT + 3 }, (_, index) =>
      command({ name: `skill-${index}`, description: null }),
    );

    const help = formatChatOpsCommandHelp({
      commands: many,
      botName: "Ops Helper",
      slack: true,
    });

    expect(help).toContain(`\`skill-${CHATOPS_HELP_LIMIT - 1}\``);
    expect(help).not.toContain(`\`skill-${CHATOPS_HELP_LIMIT}\``);
    expect(help).toContain(
      "…and 3 more. Narrow the list with `@Ops Helper help <word>`.",
    );
  });

  test("says so when the agent has no skills, after the lead", () => {
    expect(
      formatChatOpsCommandHelp({
        commands: [],
        botName: null,
        slack: true,
        lead: "I only answer commands in this channel.",
      }),
    ).toBe(
      "I only answer commands in this channel.\n\nThis agent has no skills you can run here.",
    );
  });
});

describe("filterChatOpsCommands", () => {
  test("keeps the skills whose name or description has the word", () => {
    const commands = [
      command(),
      command({ name: "handoff", description: "Notes for the next REVIEW" }),
      command({ name: "deploy-check", description: null }),
    ];

    expect(
      filterChatOpsCommands(commands, "Review").map((each) => each.name),
    ).toEqual(["pr-review", "handoff"]);
  });
});

describe("describeCommandRefusal", () => {
  test("tells the sender when the skill is not shared with them", () => {
    expect(describeCommandRefusal("pr-review", "forbidden")).toContain(
      "You do not have access to the `pr-review` skill",
    );
  });

  test.each([
    "blocked_by_agent",
    "outside_environment",
    "not_found",
    "unavailable",
  ] as const)("%s: the agent cannot run the skill now", (refusal) => {
    expect(describeCommandRefusal("pr-review", refusal)).toContain(
      "The `pr-review` skill is not available to this agent right now.",
    );
  });
});
describe("buildChatOpsCommandBlock", () => {
  test("names the command and carries the skill, never the sender's input", () => {
    const block = buildChatOpsCommandBlock({
      command: "review",
      activationBlock: '<skill_content name="pr-review">steps</skill_content>',
    });

    expect(block).toContain("The sender ran the `review` command.");
    expect(block).toContain('<skill_content name="pr-review">steps');
    // Appended to the channel's instructions, so it starts a new paragraph.
    expect(block.startsWith("\n\n")).toBe(true);
  });
});
