/**
 * The lines a terminal of `rows` rows shows after it printed `raw`. It knows
 * what the launch checks draw with: carriage return and line feed (with
 * scrolling at the bottom row), cursor up and down (which stop at the edges),
 * erase in line and in display, cursor home, saving and restoring the cursor,
 * and the alternate screen. Colors and other modes draw nothing. Lines do not
 * wrap: the launch checks turn wrapping off.
 */
export function renderTerminalScreen(raw: string, rows: number): string[] {
  let screen: string[] = Array(rows).fill("");
  let row = 0;
  let col = 0;
  let saved = { row: 0, col: 0 };
  const clearAll = () => {
    screen = Array(rows).fill("");
  };
  const token =
    // biome-ignore lint/suspicious/noControlCharactersInRegex: reading terminal output is the point
    /\u001b\[([0-9;?]*)([A-Za-z])|\u001b([78=>])|\u001b\][^\u0007]*\u0007|[\r\n]|[^\u001b\r\n]/g;
  for (const match of raw.matchAll(token)) {
    const [text, params = "", command, shortCommand] = match;
    if (text === "\r") {
      col = 0;
    } else if (text === "\n") {
      if (row === rows - 1) screen = [...screen.slice(1), ""];
      else row++;
    } else if (shortCommand === "7") {
      saved = { row, col };
    } else if (shortCommand === "8") {
      ({ row, col } = saved);
    } else if (command) {
      if (params.startsWith("?")) {
        if (params === "?1049") {
          clearAll();
          row = 0;
          col = 0;
        }
        continue;
      }
      const count = Number.parseInt(params || "1", 10) || 1;
      if (command === "A") row = Math.max(0, row - count);
      else if (command === "B") row = Math.min(rows - 1, row + count);
      else if (command === "H") {
        row = 0;
        col = 0;
      } else if (command === "J") {
        if (params === "2") clearAll();
        else {
          screen[row] = screen[row].slice(0, col);
          for (let below = row + 1; below < rows; below++) screen[below] = "";
        }
      } else if (command === "K") {
        screen[row] = params === "2" ? "" : screen[row].slice(0, col);
      } else if (command === "s") saved = { row, col };
      else if (command === "u") ({ row, col } = saved);
    } else if (!shortCommand && !text.startsWith("\u001b")) {
      const line = screen[row].padEnd(col, " ");
      screen[row] = line.slice(0, col) + text + line.slice(col + 1);
      col++;
    }
  }
  return screen.map((line) => line.trimEnd());
}
