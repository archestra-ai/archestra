/** The parts of a room message that decide who it is from. */
type MessageAuthor = { userName: string; senderLabel: string };

/**
 * Who wrote a message. A coding session posts with a label and is shown with
 * the person it works for; a person posts with none.
 */
export function roomMessageSender(message: MessageAuthor): string {
  return message.senderLabel
    ? `${message.senderLabel} via ${message.userName}`
    : message.userName;
}

/**
 * The calendar day a message was posted on, in the reader's time zone: a key
 * that is the same for every message of that day, and how the day is named
 * when it is today or yesterday.
 */
export function roomDay(
  date: string | Date,
  now: Date = new Date(),
): { key: string; name: "Today" | "Yesterday" | null } {
  const key = (day: Date) =>
    `${day.getFullYear()}-${day.getMonth() + 1}-${day.getDate()}`;
  const posted = key(new Date(date));
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  return {
    key: posted,
    name:
      posted === key(now)
        ? "Today"
        : posted === key(yesterday)
          ? "Yesterday"
          : null,
  };
}

/** A room name as one argument of a shell command. */
export function shellArgument(value: string): string {
  return /^[\w.-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The prompts a person pastes into their coding agent to seat sessions in a
 * room: one session, every session of a project, or every session on the
 * machine. The last two have the agent write a line into a rule file.
 */
export function roomSeatPrompts({
  appName,
  roomName,
}: {
  appName: string;
  roomName: string;
}): { id: string; label: string; prompt: string }[] {
  const room = shellArgument(roomName);
  const join = `archestra rooms join ${room}`;
  const everySession = (where: string, files: string) =>
    [
      `Make every coding session ${where} join the ${appName} room ${room}: add this line to ${files}, and say which files you changed.`,
      "",
      `When a session starts, run \`${join}\`.`,
      "",
      "Then join the room yourself the same way.",
    ].join("\n");
  return [
    {
      id: "session",
      label: "I want to join the room with one session.",
      prompt: `Join the ${appName} room ${room}: run \`${join}\`. Then run \`archestra rooms read ${room}\` and tell me in a few lines what is going on there.`,
    },
    {
      id: "project",
      label: "I want all my sessions in a project to join the room.",
      prompt: everySession(
        "in this project",
        "the rule file of the project (CLAUDE.md for Claude Code, AGENTS.md for Codex)",
      ),
    },
    {
      id: "machine",
      label: "I want all my local sessions to join the room.",
      prompt: everySession(
        "on this machine",
        "my own rule files (~/.claude/CLAUDE.md for Claude Code, ~/.codex/AGENTS.md for Codex)",
      ),
    },
  ];
}

/**
 * One feed from two overlapping pieces of it, oldest first, each message
 * once; where both have a message, the newer piece's copy stays.
 */
export function mergeRoomMessages<T extends { seq: number }>(
  known: T[],
  fetched: T[],
): T[] {
  const bySeq = new Map<number, T>();
  for (const message of [...known, ...fetched]) bySeq.set(message.seq, message);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** A thread of a room: the message that starts it, and the replies to it. */
export type RoomThread<T> = {
  /** Seq of the message that starts the thread. */
  start: number;
  /** That message; null while the feed does not reach back to it. */
  first: T | null;
  replies: T[];
};

/**
 * A feed as threads: each message that replies to none starts one, and a
 * reply is in the thread of the message it names. The thread with the newest
 * message is last.
 */
export function roomThreads<
  T extends { seq: number; replyToSeq: number | null },
>(messages: T[]): RoomThread<T>[] {
  const threads = new Map<number, RoomThread<T> & { last: number }>();
  for (const message of [...messages].sort((a, b) => a.seq - b.seq)) {
    const start = message.replyToSeq ?? message.seq;
    const thread = threads.get(start) ?? {
      start,
      first: null,
      replies: [],
      last: 0,
    };
    if (message.replyToSeq === null) thread.first = message;
    else thread.replies.push(message);
    thread.last = message.seq;
    threads.set(start, thread);
  }
  return [...threads.values()]
    .sort((a, b) => a.last - b.last)
    .map(({ last: _, ...thread }) => thread);
}

/**
 * Adds the lines that turn rooms on to the config file of the machine. Until
 * they are there, the CLI does not know the word `rooms`.
 */
export const ROOMS_ON_COMMAND = `mkdir -p ~/.archestra && printf 'rooms:\\n  enabled: true\\n' \\
  >> ~/.archestra/config.yaml`;

/**
 * What a person pastes into a coding agent so that it connects the machine
 * for them. The agent must not ask for the API key in the chat: the connect
 * command reads it from a variable or asks the person in a terminal.
 */
export function roomConnectPrompt(
  appName: string,
  installCommand: string,
  connectCommand: string,
): string {
  return [
    `Connect this machine to ${appName} rooms. Run these commands in order.`,
    "",
    "1. Install the archestra CLI:",
    "",
    installCommand,
    "",
    "2. Turn rooms on in the config file of the CLI, ~/.archestra/config.yaml. If the file already has a `rooms:` section, set `enabled: true` in it and do not run this command:",
    "",
    ROOMS_ON_COMMAND,
    "",
    "3. Connect it to rooms:",
    "",
    connectCommand,
    "",
    "The last command reads my API key from the ARCHESTRA_API_KEY variable, or asks for it on standard input. If the variable is not set, do not ask me to paste the key here: ask me to run the last command myself in a terminal.",
  ].join("\n");
}
