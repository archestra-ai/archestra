/**
 * Commands typed after mentioning an agent's bot ("@agent review <PR URL>"),
 * each mapped to a skill. Provider-neutral: Slack and MS Teams share the
 * parsing, the help text and the framing the model receives.
 *
 * A mention is used, not a slash command, because neither platform can run a
 * slash command inside a thread, which is where most of this work happens.
 */

import type { SkillActivationRefusal } from "@/services/skill-user-activation";
import type { ChatOpsCommandWithSkill } from "@/types/chatops-command";

/** The built-in command that lists a channel's commands. */
export const CHATOPS_HELP_COMMAND = "help";

/**
 * The command a message starts with, if it could be one: the first word, lower
 * case, with an optional leading "/", and the rest of the message as its input.
 * `text` has the bot mention already stripped.
 *
 * Null when the first word cannot be a command name. Whether a command of that
 * name exists is the caller's question, so "review the plan with me" parses
 * here and stays an ordinary message wherever no `review` command is defined.
 */
export function parseChatOpsCommand(
  text: string,
): { name: string; args: string } | null {
  const trimmed = text.trim().replace(/^\//, "");
  const [, word, rest = ""] = trimmed.match(/^(\S+)(?:\s+([\s\S]*))?$/) ?? [];
  if (!word) return null;
  // "help?" and "summarize." are the command, with punctuation after it.
  const name = (rest ? word : word.replace(/[.!?]+$/, "")).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) return null;
  return { name, args: rest.trim() };
}

/**
 * The reply to `help`: the commands this agent offers in this channel. Slack
 * renders mrkdwn and Teams Markdown, where a list needs its own paragraph.
 */
export function formatChatOpsCommandHelp(params: {
  commands: ChatOpsCommandWithSkill[];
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
    return [...lead, "No commands are set up for this channel yet."].join("\n");
  }
  return [
    ...lead,
    bold("Commands"),
    ...(slack ? [] : [""]),
    ...commands.map((command) => {
      const usage = [command.name, command.argumentHint]
        .filter(Boolean)
        .join(" ");
      const description = firstLine(
        command.description ?? command.skillDescription,
      );
      return `${slack ? "•" : "-"} \`${usage}\`${description ? ` — ${description}` : ""}`;
    }),
    "",
    `Mention me with a command, for example \`${mention} ${commands[0].name}\`.`,
  ].join("\n");
}

/** What to tell someone whose command's skill could not be activated for them. */
export function describeCommandRefusal(
  command: string,
  refusal: SkillActivationRefusal,
): string {
  switch (refusal) {
    case "forbidden":
      return `You do not have access to the skill behind \`${command}\`. Ask an admin to share it with you.`;
    case "blocked_by_agent":
    case "outside_environment":
      return `This agent cannot use the skill behind \`${command}\`. Ask an admin to check the command.`;
    case "not_found":
    case "unavailable":
      return `The skill behind \`${command}\` is no longer available. Ask an admin to check the command.`;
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
