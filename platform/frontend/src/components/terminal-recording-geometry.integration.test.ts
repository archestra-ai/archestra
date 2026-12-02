// @vitest-environment node
import { Terminal } from "@xterm/xterm";
import { expect, test } from "vitest";
import { prepareTerminalRecording } from "./terminal-recording-geometry";

test("a captured screen keeps the background tmux trimmed from its line ends", async () => {
  // Live output keeps its line ends as written; only the captured screen,
  // whose trailing spaces `tmux capture-pane -e` dropped, is restored.
  const live = "\x1b[48;5;235mlive\x1b[0m\x1b[48;5;235m\r\n\x1b[0m";
  // The trimmed spaces had the attribute in effect at each line's end: the
  // first line's set at its end, the second's carried from the first, the
  // third's reset.
  const capture =
    "\x1b[2J\x1b[H\x1b]777;archestra-terminal-size=8x4\x07" +
    "ab\x1b[48;5;235m\ncd\nef\x1b[0m\n";
  const recording = prepareTerminalRecording(live + capture);
  expect(recording.content.startsWith(live)).toBe(true);
  const terminal = new Terminal({ ...recording.dimensions, convertEol: true });
  try {
    await new Promise<void>((resolve) =>
      terminal.write(recording.content, resolve),
    );
    const buffer = terminal.buffer.active;
    const painted = (row: number) =>
      Array.from({ length: 8 }, (_, x) =>
        buffer.getLine(row)?.getCell(x)?.isBgDefault() ? "." : "#",
      ).join("");
    expect(buffer.getLine(0)?.translateToString(true)).toBe("ab");
    expect(painted(0)).toBe("..######");
    expect(painted(1)).toBe("########");
    expect(painted(2)).toBe("##......");
  } finally {
    terminal.dispose();
  }
});
