"""Check the Claude MCP status formats before the real-client startup tests."""

import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import time
import unittest


BIN = Path(os.environ.get("ARCHESTRA_TEST_WRAPPERS", "/usr/local/bin"))
gateway_state = runpy.run_path(str(BIN / "archestra-claude-tui-start"))["gateway_state"]


class GatewayStateTest(unittest.TestCase):
    def test_ready_requires_connection_and_positive_tool_count(self):
        for row in (
            "archestra connected 3 tools",
            "archestra connected 1 tool",
            "archestra connected 12 tools",
            "\u276f \u2714 archestra 3 tools",
            "\u2714 archestra 1 tool",
            "\u2714 archestra 12 tools",
        ):
            with self.subTest(row=row):
                self.assertEqual(gateway_state(row), "ready")

    def test_failed_connection_wins_over_cached_tools(self):
        for row in (
            "archestra failed",
            "archestra FAILED 3 tools",
            "\u276f \u2718 archestra",
            "\u2718 archestra 3 tools",
            "\u2718 archestra connected 3 tools",
            "\u2714 archestra failed 3 tools",
        ):
            with self.subTest(row=row):
                self.assertEqual(gateway_state(row), "failed")

    def test_unknown_empty_or_unrelated_status_never_submits(self):
        for row in (
            "",
            "archestra connected 0 tools",
            "\u2714 archestra 0 tools",
            "archestra connecting 3 tools",
            "archestra disconnected 3 tools",
            "archestra 3 tools",
            "archestra connected",
            "\u2714 archestra",
            "\u2714 other-server 3 tools",
            "\u2714 archestra-other 3 tools",
            "\u2714 my-archestra 3 tools",
            "Built-in MCPs (always available)",
        ):
            with self.subTest(row=row):
                self.assertEqual(gateway_state(row), "pending")

    def test_menu_uses_only_the_exact_gateway_row(self):
        self.assertEqual(gateway_state(
            "\u2714 archestra-other 9 tools\n\u276f \u2718 archestra\n"
            "https://code.claude.com/docs/en/mcp for help"
        ), "failed")
        self.assertEqual(gateway_state(
            "\u2718 other-server\nBuilt-in MCPs (always available)\n"
            "\u276f \u2714 archestra 3 tools"
        ), "ready")


# A stand-in TUI whose gateway connects after GATEWAY_DELAY seconds. An open
# /mcp dialog keeps the state it opened with, as a resumed Claude TUI can.
FAKE_TUI = r"""
import os, sys, termios, time, tty
start, delay, out = time.monotonic(), float(os.environ["GATEWAY_DELAY"]), os.environ["RESULT"]
fd = sys.stdin.fileno()
tty.setraw(fd)
def prompt():
    sys.stdout.write("\x1b[2J\x1b[H\u276f \r\n  \u23f5\u23f5 bypass permissions on\r\n")
    sys.stdout.flush()
prompt()
opens, buf, menu = 0, "", False
while True:
    ch = os.read(fd, 1).decode(errors="replace")
    if menu:
        if ch == "\x1b":
            menu = False
            prompt()
        continue
    if ch in "\r\n":
        line, buf = buf.strip(), ""
        if line == "/mcp":
            opens, menu = opens + 1, True
            state = "\u2714 connected \u00b7 3 tools" if time.monotonic() - start >= delay else "connecting\u2026"
            sys.stdout.write("\x1b[2J\x1b[H Manage MCP servers\r\n\r\n   archestra \u00b7 " + state + "\r\n")
            sys.stdout.flush()
        elif line:
            open(out, "w").write(f"{opens} {line}")
            break
    elif ch != "\x1b":
        buf += ch
"""


class SlowGatewayTest(unittest.TestCase):
    def test_reopens_the_dialog_sparingly_while_the_gateway_connects(self):
        # Every reopen leaves "/mcp \u23bf MCP dialog dismissed" in the
        # transcript. Polling twice a second opened it about 8 times here.
        with tempfile.TemporaryDirectory() as directory:
            fake, result = Path(directory, "fake.py"), Path(directory, "result")
            fake.write_text(FAKE_TUI)
            socket = f"tui-start-{os.getpid()}"
            command = (
                f"GATEWAY_DELAY=5 RESULT={result} ARCHESTRA_AGENT_RUNTIME_TASK=the-task "
                f"python3 {BIN / 'archestra-claude-tui-start'} python3 {fake}; sleep 30"
            )
            subprocess.run(
                ["tmux", "-L", socket, "new-session", "-d", "-x", "120", "-y", "30", command],
                check=True,
            )
            try:
                deadline = time.monotonic() + 30
                while not (result.exists() and result.read_text()) and time.monotonic() < deadline:
                    time.sleep(0.1)
                opens, task = result.read_text().split(" ", 1)
            finally:
                subprocess.run(["tmux", "-L", socket, "kill-server"], check=False)
        self.assertEqual(task, "the-task")
        self.assertLessEqual(int(opens), 4)


if __name__ == "__main__":
    unittest.main()
