// @vitest-environment node
import { describe, expect, test } from "vitest";
import {
  mergeRoomMessages,
  roomConnectPrompt,
  roomDay,
  roomMessageSender,
  roomSeatPrompts,
  roomThreads,
  shellArgument,
} from "./rooms.utils";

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

describe("roomSeatPrompts", () => {
  test("each prompt joins the room as the shell takes its name", () => {
    const prompts = roomSeatPrompts({
      appName: "Archestra",
      roomName: "CI cost cutting",
    });
    expect(prompts.map((prompt) => prompt.id)).toEqual([
      "session",
      "project",
      "machine",
    ]);
    for (const { prompt } of prompts) {
      expect(prompt).toContain("`archestra rooms join 'CI cost cutting'`");
    }
    expect(prompts[2].prompt).toContain("~/.claude/CLAUDE.md");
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

describe("roomConnectPrompt", () => {
  test("gives the agent the three commands in order and keeps the API key out of the chat", () => {
    const prompt = roomConnectPrompt(
      "Acme",
      "curl -fsSL https://archestra.example/api/archestra-cli/install.sh | sh",
      "archestra rooms connect --url https://archestra.example",
    );

    const install = prompt.indexOf("install.sh | sh");
    const config = prompt.indexOf(">> ~/.archestra/config.yaml");
    const connect = prompt.indexOf(
      "\narchestra rooms connect --url https://archestra.example\n",
    );
    expect(install).toBeGreaterThan(-1);
    expect(config).toBeGreaterThan(install);
    expect(connect).toBeGreaterThan(config);
    expect(prompt).toContain("do not ask me to paste the key here");
  });
});
