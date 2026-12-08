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
 * The member whose "Waiting for you" list a new message goes into, as the
 * name to send in `askEmail`; null when it goes into nobody's.
 *
 * It is the first member, other than the poster, that the text mentions as
 * `@Name`: the name without white space, compared without case
 * (`@InnokentiiKonstantinov`, `@kesha`). With no such mention, a reply waits
 * for the person who wrote the message it answers, when a person wrote it
 * and that person is not the poster.
 */
export function askedRoomMember(params: {
  body: string;
  /** The names of the room's members. */
  members: string[];
  /** The poster's own name. */
  me: string;
  /** The message this one replies to, if any. */
  replyTo?: MessageAuthor | null;
}): string | null {
  const { body, me, replyTo } = params;
  // The server takes a name only one member has; a shared one cannot be asked.
  // Counted in one pass: a room can have every person of the organization.
  const holders = new Map<string, number>();
  for (const name of params.members) {
    holders.set(name, (holders.get(name) ?? 0) + 1);
  }
  const askable = params.members.filter(
    (name) => name !== me && holders.get(name) === 1,
  );

  const text = body.toLowerCase();
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    // An `@` inside a word, as in an email address, starts no mention.
    if (NAME_CHARACTER_BEFORE.test(text.slice(0, at))) continue;
    const rest = text.slice(at + 1);
    const mentioned = askable.find((name) => {
      const handle = name.replace(/\s+/g, "").toLowerCase();
      return (
        handle.length > 0 &&
        rest.startsWith(handle) &&
        // `@Ann` does not mention Ann inside `@Anna`.
        !NAME_CHARACTER.test(rest.slice(handle.length))
      );
    });
    if (mentioned) return mentioned;
  }

  if (replyTo && !replyTo.senderLabel && askable.includes(replyTo.userName)) {
    return replyTo.userName;
  }
  return null;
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

// === internal ===

/** A character that continues a name: a letter, a digit or an underscore. */
const NAME_CHARACTER = /^[\p{L}\p{N}_]/u;
const NAME_CHARACTER_BEFORE = /[\p{L}\p{N}_]$/u;
