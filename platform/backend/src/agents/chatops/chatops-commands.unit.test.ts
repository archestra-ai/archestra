import { describe, expect, test } from "vitest";
import type { ChatOpsCommandWithSkill } from "@/types/chatops-command";
import {
  buildChatOpsCommandBlock,
  describeCommandRefusal,
  formatChatOpsCommandHelp,
  parseChatOpsCommand,
} from "./chatops-commands";

function command(
  overrides: Partial<ChatOpsCommandWithSkill> = {},
): ChatOpsCommandWithSkill {
  return {
    id: "command-id",
    organizationId: "org-id",
    agentId: "agent-id",
    channelBindingId: null,
    name: "review",
    skillId: "skill-id",
    description: null,
    argumentHint: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    skillName: "pr-review",
    skillDescription: "Review a pull request",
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
    expect(parseChatOpsCommand(`${"a".repeat(33)} now`)).toBeNull();
  });
});

describe("formatChatOpsCommandHelp", () => {
  const commands = [
    command({ argumentHint: "<PR URL>" }),
    command({
      name: "handoff",
      description: "Write a handoff note\nfor the next on-call",
    }),
  ];

  test("lists each command with its input and what it does, in Slack's markup", () => {
    expect(
      formatChatOpsCommandHelp({
        commands,
        botName: "Ops Helper",
        slack: true,
      }),
    ).toBe(
      [
        "*Commands*",
        "• `review <PR URL>` — Review a pull request",
        "• `handoff` — Write a handoff note",
        "",
        "Mention me with a command, for example `@Ops Helper review`.",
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
        "- `review <PR URL>` — Review a pull request",
        "- `handoff` — Write a handoff note",
        "",
        "Mention me with a command, for example `@Ops Helper review`.",
      ].join("\n"),
    );
  });

  test("says so when a channel has no commands, after the lead", () => {
    expect(
      formatChatOpsCommandHelp({
        commands: [],
        botName: null,
        slack: true,
        lead: "I only answer commands in this channel.",
      }),
    ).toBe(
      "I only answer commands in this channel.\n\nNo commands are set up for this channel yet.",
    );
  });
});

describe("describeCommandRefusal", () => {
  test("tells the sender when the skill is not shared with them", () => {
    expect(describeCommandRefusal("review", "forbidden")).toContain(
      "You do not have access to the skill behind `review`",
    );
  });

  test.each(["blocked_by_agent", "outside_environment"] as const)(
    "%s: the agent cannot use the skill",
    (refusal) => {
      expect(describeCommandRefusal("review", refusal)).toContain(
        "This agent cannot use the skill behind `review`",
      );
    },
  );

  test.each(["not_found", "unavailable"] as const)(
    "%s: the skill is gone",
    (refusal) => {
      expect(describeCommandRefusal("review", refusal)).toContain(
        "no longer available",
      );
    },
  );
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
