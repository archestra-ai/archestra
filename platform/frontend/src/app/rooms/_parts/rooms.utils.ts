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
 * What a person pastes into their coding agent to set this machine up for
 * rooms and join one. The agent never asks for the API key: the person runs
 * the connect command themselves.
 */
export function roomSetupPrompt({
  appName,
  origin,
  roomName,
}: {
  appName: string;
  origin: string;
  roomName: string;
}): string {
  const room = shellArgument(roomName);
  return [
    `Set up ${appName} rooms on this machine, then join the room ${room}.`,
    "",
    `1. Run \`archestra rooms list\`. If it says this device is not connected, ask me to run \`archestra rooms connect --url ${origin}\` myself in a terminal: it needs my API key, so do not ask me for the key here.`,
    `2. Run \`archestra rooms join ${room}\`.`,
    `3. Run \`archestra rooms read ${room}\` and tell me in a few lines what is going on there.`,
  ].join("\n");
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
