"""Check the Claude MCP status formats before the real-client startup tests."""

import os
from pathlib import Path
import runpy
import unittest


BIN = Path(os.environ.get("ARCHESTRA_TEST_WRAPPERS", "/usr/local/bin"))
tui_start = runpy.run_path(str(BIN / "archestra-claude-tui-start"))
gateway_state = tui_start["gateway_state"]
mcp_menu = tui_start["mcp_menu"]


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


class McpMenuTest(unittest.TestCase):
    def test_finds_each_supported_dialog_heading(self):
        for heading in ("Manage MCP servers", "MCP servers"):
            with self.subTest(heading=heading):
                screen = (
                    "\u276f /mcp\n" + "\u2500" * 20 + f"\n  {heading}\n  1 server\n"
                    "    Other MCPs\n  \u276f \u2714 archestra   3 tools\n"
                )
                menu = mcp_menu(screen)
                self.assertIsNotNone(menu)
                self.assertEqual(gateway_state(menu), "ready")

    def test_command_palette_and_prompt_are_not_the_dialog(self):
        for screen in (
            (
                "\u276f /mcp\n  \u276f /mcp                        Manage MCP servers\n"
                "    /status                     Show version, account, model, MCP servers, and setup warnings\n"
            ),
            "\u276f \n  \u23f5\u23f5 bypass permissions on (shift+tab to cycle)\n",
            "\u276f list my MCP servers\n",
        ):
            with self.subTest(screen=screen):
                self.assertIsNone(mcp_menu(screen))


if __name__ == "__main__":
    unittest.main()
