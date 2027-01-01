/**
 * Commands typed after mentioning an agent's bot ("@agent pr-review <PR URL>").
 * Every skill the agent has is a command, named after the skill, with nothing
 * to set up. Provider-neutral: Slack and MS Teams share the parsing, the help
 * text and the framing the model receives.
 *
 * A mention is used, not a slash command, because neither platform can run a
 * slash command inside a thread, which is where most of this work happens.
 */

import type { SkillActivationRefusal } from "@/services/skill-user-activation";

/** The built-in command that lists the agent's commands. */
export const CHATOPS_HELP_COMMAND = "help";

/** How many commands one help reply lists before it asks for a search word. */
const CHATOPS_HELP_LIMIT = 15;

/** A skill as a command: its name is what people type. */
export interface ChatOpsSkillCommand {
  name: string;
  description: string | null;
}

/**
 * The word that runs a skill: its name in lower-case kebab-case. Most skill
 * names already are; a built-in one such as "Build App" becomes `build-app`,
 * so every skill can be typed as one word.
 */
export function chatOpsCommandName(skillName: string): string {
  return skillName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/**
 * The command a message starts with, if it could be one: the first word, lower
 * case, with an optional leading "/", and the rest of the message as its input.
 * `text` has the bot mention already stripped.
 *
 * Null when the first word cannot be a skill's name. Whether the agent has a
 * skill of that name is the caller's question, so "review the plan with me"
 * parses here and stays an ordinary message unless a skill is named `review`.
 */
export function parseChatOpsCommand(
  text: string,
): { name: string; args: string } | null {
  const trimmed = text.trim().replace(/^\//, "");
  const [, word, rest = ""] = trimmed.match(/^(\S+)(?:\s+([\s\S]*))?$/) ?? [];
  if (!word) return null;
  // "help?" and "summarize." are the command, with punctuation after it.
  const name = (rest ? word : word.replace(/[.!?]+$/, "")).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) return null;
  return { name, args: rest.trim() };
}

/**
 * The commands whose name or description contains a word, for `help <word>`.
 */
export function filterChatOpsCommands(
  commands: ChatOpsSkillCommand[],
  word: string,
): ChatOpsSkillCommand[] {
  const needle = word.toLowerCase();
  return commands.filter(
    (command) =>
      command.name.toLowerCase().includes(needle) ||
      (command.description ?? "").toLowerCase().includes(needle),
  );
}

/**
 * The reply to `help`: the skills this sender can run through this agent. An
 * agent can have far more skills than a chat message should list, so the reply
 * stops at CHATOPS_HELP_LIMIT and says how to narrow it. Slack renders mrkdwn
 * and Teams Markdown, where a list needs its own paragraph.
 */
export function formatChatOpsCommandHelp(params: {
  commands: ChatOpsSkillCommand[];
  /** The name to mention, as the platform shows it. */
  botName: string | null;
  slack: boolean;
  /** Said first, when the reply answers something other than `help`. */
  lead?: string;
}): string {
  const { commands, slack } = params;
  const mention = `@${params.botName ?? "agent"}`;
  const bold = (text: string) => (slack ? `*${text}*` : `**${text}**`);
  const lead = params.lead ? [params.lead, ""] : [];
  if (commands.length === 0) {
    return [...lead, "This agent has no skills you can run here."].join("\n");
  }
  const shown = commands.slice(0, CHATOPS_HELP_LIMIT);
  const hidden = commands.length - shown.length;
  return [
    ...lead,
    bold("Commands"),
    ...(slack ? [] : [""]),
    ...shown.map((command) => {
      const description = firstLine(command.description ?? "");
      return `${slack ? "•" : "-"} \`${command.name}\`${description ? ` — ${description}` : ""}`;
    }),
    "",
    ...(hidden > 0
      ? [
          `…and ${hidden} more. Narrow the list with \`${mention} help <word>\`.`,
          "",
        ]
      : []),
    `Mention me with a command, for example \`${mention} ${shown[0].name}\`. What you write after it is its input.`,
  ].join("\n");
}

/** What to tell someone whose command's skill could not be activated for them. */
export function describeCommandRefusal(
  command: string,
  refusal: SkillActivationRefusal,
): string {
  switch (refusal) {
    case "forbidden":
      return `You do not have access to the \`${command}\` skill. Ask an admin to share it with you.`;
    case "blocked_by_agent":
    case "outside_environment":
    case "not_found":
    case "unavailable":
      return `The \`${command}\` skill is not available to this agent right now.`;
  }
}

/**
 * What the model receives ahead of a command's message: that a command was
 * run, then the skill's own activation block. The command's input stays where
 * the sender typed it, in their message, so nothing they wrote is repeated
 * here with more authority than they have.
 */
export function buildChatOpsCommandBlock(params: {
  command: string;
  activationBlock: string;
}): string {
  return [
    "",
    "",
    `The sender ran the \`${params.command}\` command. Carry it out by following the skill below; what they wrote after the command name is its input.`,
    "",
    params.activationBlock,
  ].join("\n");
}

function firstLine(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}
