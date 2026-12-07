// @vitest-environment node
import { describe, expect, test } from "vitest";
import {
  askedRoomMember,
  mergeRoomMessages,
  roomDay,
  roomMessageSender,
  roomThreads,
  shellArgument,
} from "./rooms.utils";

const members = ["Ann", "Anna Lee", "Innokentii Konstantinov", "Kesha"];
const ask = (
  body: string,
  replyTo?: { userName: string; senderLabel: string },
) => askedRoomMember({ body, members, me: "Kesha", replyTo });

describe("askedRoomMember", () => {
  test("a room with every person of a large organization is answered at once", () => {
    const everyone = Array.from({ length: 100_000 }, (_, i) => `Person ${i}`);
    const started = performance.now();
    expect(
      askedRoomMember({
        body: "@Person99999 take a look",
        members: [...everyone, "Person 7"],
        me: "Person 0",
      }),
    ).toBe("Person 99999");
    expect(
      askedRoomMember({
        body: "@Person7 take a look",
        members: [...everyone, "Person 7"],
        me: "Person 0",
      }),
    ).toBe(null);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test("a mention is the name without white space, compared without case", () => {
    expect(ask("@InnokentiiKonstantinov take a look")).toBe(
      "Innokentii Konstantinov",
    );
    expect(ask("could you check, @annalee?")).toBe("Anna Lee");
    expect(askedRoomMember({ body: "ping @kesha", members, me: "Ann" })).toBe(
      "Kesha",
    );
  });

  test("the first mention in the text wins, and one of a non-member or of the poster is passed over", () => {
    expect(ask("@nobody @Kesha @Ann and @AnnaLee")).toBe("Ann");
  });

  test("a name inside a longer word is not a mention", () => {
    expect(ask("@Anna is not here")).toBe(null);
    expect(ask("@Ann, are you?")).toBe("Ann");
    expect(ask("mail ann@annalee.example")).toBe(null);
  });

  test("a reply waits for the person who wrote the message, unless the text mentions someone", () => {
    const fromAnn = { userName: "Ann", senderLabel: "" };

    expect(ask("on it", fromAnn)).toBe("Ann");
    expect(ask("@AnnaLee knows", fromAnn)).toBe("Anna Lee");
  });

  test("a reply to a coding session, to oneself or to someone who left waits for no one", () => {
    expect(ask("ok", { userName: "Ann", senderLabel: "claude-8e82" })).toBe(
      null,
    );
    expect(ask("ok", { userName: "Kesha", senderLabel: "" })).toBe(null);
    expect(ask("ok", { userName: "Gone", senderLabel: "" })).toBe(null);
  });

  test("a name two members share is not asked: the server could not tell them apart", () => {
    expect(
      askedRoomMember({
        body: "@Sam",
        members: ["Kesha", "Sam", "Sam"],
        me: "Kesha",
        replyTo: { userName: "Sam", senderLabel: "" },
      }),
    ).toBe(null);
  });

  test("plain text asks no one", () => {
    expect(ask("deployed to staging")).toBe(null);
  });
});

describe("roomMessageSender", () => {
  test("a coding session is shown with the person it works for", () => {
    expect(
      roomMessageSender({ userName: "Kesha", senderLabel: "claude-8e82" }),
    ).toBe("claude-8e82 via Kesha");
    expect(roomMessageSender({ userName: "Kesha", senderLabel: "" })).toBe(
      "Kesha",
    );
  });
});

describe("shellArgument", () => {
  test("quotes a name the shell would split or expand", () => {
    expect(shellArgument("backend-2.0")).toBe("backend-2.0");
    expect(shellArgument("release notes")).toBe("'release notes'");
    expect(shellArgument("kesha's")).toBe("'kesha'\\''s'");
  });
});

describe("mergeRoomMessages", () => {
  test("joins overlapping pieces in order, keeping the newer copy", () => {
    expect(
      mergeRoomMessages(
        [
          { seq: 3, body: "c" },
          { seq: 4, body: "d" },
        ],
        [
          { seq: 2, body: "b" },
          { seq: 4, body: "d2" },
        ],
      ),
    ).toEqual([
      { seq: 2, body: "b" },
      { seq: 3, body: "c" },
      { seq: 4, body: "d2" },
    ]);
  });
});

describe("roomThreads", () => {
  test("puts each reply under the message it names, the thread with the newest message last", () => {
    const message = (seq: number, replyToSeq: number | null = null) => ({
      seq,
      replyToSeq,
    });

    const threads = roomThreads([
      message(5, 4),
      message(4),
      message(6),
      message(7, 4),
      // Its thread starts before the feed does.
      message(8, 1),
    ]);

    expect(
      threads.map((thread) => [
        thread.start,
        thread.first?.seq ?? null,
        thread.replies.map((reply) => reply.seq),
      ]),
    ).toEqual([
      [6, 6, []],
      [4, 4, [5, 7]],
      [1, null, [8]],
    ]);
  });
});

describe("roomDay", () => {
  const now = new Date(2026, 11, 7, 9, 30);

  test("today and yesterday are named, earlier days are not", () => {
    expect(roomDay(new Date(2026, 11, 7, 0, 5), now).name).toBe("Today");
    expect(roomDay(new Date(2026, 11, 6, 23, 55), now).name).toBe("Yesterday");
    expect(roomDay(new Date(2026, 11, 5, 12, 0), now).name).toBe(null);
  });

  test("messages of one day share a key, and those of another do not", () => {
    const morning = roomDay(new Date(2026, 11, 5, 8, 0), now).key;
    expect(roomDay(new Date(2026, 11, 5, 22, 0), now).key).toBe(morning);
    expect(roomDay(new Date(2026, 11, 4, 22, 0), now).key).not.toBe(morning);
  });
});
