"""Exercise the installed Hermes TUI with a stalled package index and local APIs.

Run inside agent-hermes; no external network or provider credentials are needed.
"""

import fcntl
import json
import os
from pathlib import Path
import pty
import select
import signal
import struct
import subprocess
import tempfile
import termios
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class HermesStartupTest(unittest.TestCase):
    def test_installed_release_matches_install_stamp(self):
        stamp = json.loads(Path("/opt/hermes/install-stamp.json").read_text())
        result = subprocess.run(
            [
                "/opt/hermes/.venv/bin/python",
                "-c",
                "import importlib.metadata; print(importlib.metadata.version('hermes-agent'))",
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.stdout.strip(), stamp["baseVersion"])

    def test_discovery_thread_does_not_import_the_mcp_sdk(self):
        # A first SDK import on the discovery thread races the main thread's
        # imports and can leave the process without the SDK's HTTP transport.
        # Discovery stops where the real one starts, at the SDK import, so the
        # test never waits on a connection.
        script = (
            "import logging, threading\n"
            "from hermes_cli import mcp_startup\n"
            "from tools.mcp import connection as mcp_tool, manager as mcp_tool_manager\n"
            "callers, ensure = [], mcp_tool._ensure_mcp_sdk\n"
            "def recording_ensure():\n"
            "    callers.append(threading.current_thread().name)\n"
            "    return ensure()\n"
            "def discover_without_connecting(**kwargs):\n"
            "    mcp_tool._ensure_mcp_sdk()\n"
            "    return []\n"
            "mcp_tool._ensure_mcp_sdk = recording_ensure\n"
            "mcp_tool_manager.discover_mcp_tools = discover_without_connecting\n"
            "mcp_startup.start_background_mcp_discovery(logger=logging.getLogger('test'), thread_name='test-discovery')\n"
            "assert mcp_startup.join_mcp_discovery(timeout=30), 'discovery did not finish'\n"
            "assert callers[:1] == ['MainThread'], f'first MCP SDK import ran on {callers}'\n"
            "assert mcp_tool.streamable_http_client is not None, 'the MCP SDK has no HTTP transport'\n"
        )
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, "config.yaml").write_text(json.dumps({"mcp_servers": {"archestra": {"url": "http://127.0.0.1:9/mcp"}}}))
            try:
                result = subprocess.run(
                    ["/opt/hermes/.venv/bin/python", "-c", script],
                    env={**os.environ, "HERMES_HOME": directory},
                    capture_output=True,
                    text=True,
                    timeout=90,
                )
            except subprocess.TimeoutExpired as error:
                self.fail(f"SDK import check timed out: {error.stdout}{error.stderr}")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_task_completes_without_package_downloads(self):
        for mode in ("one_shot", "interactive"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                self.run_task(Path(directory), mode)

    def run_task(self, root, mode):
        server = RuntimeAPIs()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        origin = f"http://127.0.0.1:{server.server_port}"
        runtime = root / "runtime"
        home = root / "home"
        home.mkdir()
        env = {
            **os.environ,
            "HOME": str(home),
            "TERM": "xterm-256color",
            "ARCHESTRA_LLM_PROXY_PROTOCOL": "openai_chat",
            "ARCHESTRA_AGENT_RUNTIME_DIR": str(runtime),
            "ARCHESTRA_AGENT_RUNTIME_MODE": mode,
            "ARCHESTRA_AGENT_RUNTIME_NATIVE_MODEL": "gpt-4.1",
            "ARCHESTRA_AGENT_RUNTIME_TASK_ID": "startup-test",
            "ARCHESTRA_AGENT_RUNTIME_TASK": "Use the echo tool, then reply STARTUP_OK.",
            "ARCHESTRA_MCP_GATEWAY_URL": f"{origin}/mcp",
            "ARCHESTRA_MCP_GATEWAY_TOKEN": "test-token",
            "OPENAI_BASE_URL": f"{origin}/v1",
            "OPENAI_API_KEY": "test-key",
            "PIP_INDEX_URL": f"{origin}/simple",
            "PIP_DEFAULT_TIMEOUT": "120",
            "UV_DEFAULT_INDEX": f"{origin}/simple",
            # Exercise the config opt-out even when Hermes has a writable
            # target (which overrides HERMES_DISABLE_LAZY_INSTALLS).
            "HERMES_LAZY_INSTALL_TARGET": str(root / "optional-packages"),
        }
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 160, 0, 0))
        process = subprocess.Popen(
            ["archestra-hermes"],
            cwd=home,
            env=env,
            stdin=slave,
            stdout=slave,
            stderr=slave,
            start_new_session=True,
        )
        os.close(slave)
        output = bytearray()
        started = time.monotonic()
        followup_sent = False
        try:
            transcript = runtime / "readable-transcript.json"
            # Generous for a contended builder; a healthy run takes under 10s.
            while time.monotonic() - started < 60:
                if server.package_requests:
                    break
                if select.select([master], [], [], 0.1)[0]:
                    try:
                        output.extend(os.read(master, 65536))
                    except OSError:
                        break
                if mode == "interactive" and transcript.exists():
                    try:
                        entries = json.loads(transcript.read_text())["entries"]
                    except json.JSONDecodeError:
                        continue
                    answers = count_answers(entries)
                    if answers == 1 and not followup_sent and server.input_ready.is_set():
                        os.write(master, b"Reply STARTUP_OK again.")
                        time.sleep(0.2)
                        os.write(master, b"\r")
                        followup_sent = True
                    if answers == 2:
                        break
                if process.poll() is not None:
                    break
            self.assertFalse(
                server.package_requests,
                "Startup attempted an optional package download",
            )
            self.assertGreater(server.tool_calls, 0, "The real MCP tool was not executed" + hermes_errors(runtime))
            self.assertEqual(
                server.onboarding_notes, 0,
                "Hermes asked the model for a first-contact introduction",
            )
            self.assertTrue(transcript.exists(), output.decode(errors="replace")[-4000:])
            entries = json.loads(transcript.read_text())["entries"]
            self.assertGreater(count_answers(entries), 0, entries)
            if mode == "one_shot":
                self.assertEqual(
                    (runtime / "final-answer.txt").read_text().strip(), "STARTUP_OK"
                )
                self.assertEqual(process.wait(timeout=5), 0)
                self.assertTrue((runtime / "turn-complete").exists())
            else:
                self.assertIsNone(
                    process.poll(), "Interactive TUI must stay available for input"
                )
                self.assertEqual(count_answers(entries), 2, entries)
            print(
                f"Hermes {mode}: MCP tool and streamed answer completed "
                f"in {time.monotonic() - started:.1f}s",
                flush=True,
            )
        finally:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait(timeout=5)
            # Hermes runs hooks in their own sessions, so they can outlive the
            # group kill and still write under the temporary directory.
            stop_runtime_processes(runtime)
            os.close(master)
            server.release_packages.set()
            server.shutdown()
            server.server_close()


class RuntimeAPIs(ThreadingHTTPServer):
    def __init__(self):
        super().__init__(("127.0.0.1", 0), RequestHandler)
        self.package_requests = []
        self.tool_calls = 0
        self.onboarding_notes = 0
        self.release_packages = threading.Event()
        self.input_ready = threading.Event()


class RequestHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        if self.path.startswith("/simple"):
            self.server.package_requests.append(self.path)
            self.server.release_packages.wait(120)
        self.send_response(405)
        self.end_headers()

    def do_DELETE(self):
        self.send_response(200)
        self.end_headers()

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/mcp/runtime-status":
            self.respond({})
            if request.get("attentionState") == "input_required":
                self.server.input_ready.set()
            return
        if self.path == "/mcp":
            if "id" not in request:
                self.send_response(202)
                self.end_headers()
                return
            method = request["method"]
            if method == "tools/list":
                # A gateway slower than Hermes's default discovery bound. The
                # first turn must still declare its tools.
                time.sleep(2.5)
            if method == "tools/call":
                self.server.tool_calls += 1
            result = {
                "initialize": {
                    "protocolVersion": "2025-03-26",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "startup-test", "version": "1"},
                },
                "tools/list": {"tools": [{
                    "name": "echo",
                    "description": "Return the startup test value",
                    "inputSchema": {"type": "object", "properties": {}},
                }]},
                "tools/call": {"content": [{"type": "text", "text": "ECHO_OK"}]},
                "resources/list": {"resources": []},
                "prompts/list": {"prompts": []},
            }.get(method)
            if result is None:
                # Answer like the gateway's MCP SDK does for a method it does
                # not serve, e.g. Hermes 1.0's server/discover probe, so
                # Hermes falls back to initialize.
                self.respond({
                    "jsonrpc": "2.0",
                    "id": request["id"],
                    "error": {"code": -32601, "message": f"Method not found: {method}"},
                })
                return
            self.respond({"jsonrpc": "2.0", "id": request["id"], "result": result})
            return
        tools = request.get("tools", [])
        if any(
            ONBOARDING_NOTE in json.dumps(m.get("content"))
            for m in request.get("messages", [])
        ):
            self.server.onboarding_notes += 1
        echo = next(
            (t["function"]["name"] for t in tools
             if t["function"]["name"].endswith("echo")),
            None,
        )
        has_result = any(m.get("role") == "tool" for m in request["messages"])
        message = {"role": "assistant", "content": "STARTUP_OK"}
        finish = "stop"
        if echo and not has_result:
            message = {
                "role": "assistant",
                "content": None,
                "tool_calls": [{
                    "id": "call-echo",
                    "type": "function",
                    "function": {"name": echo, "arguments": "{}"},
                }],
            }
            finish = "tool_calls"
        response = {
            "id": "chatcmpl-test",
            "object": "chat.completion",
            "created": 1,
            "model": "gpt-4.1",
            "choices": [{"index": 0, "message": message, "finish_reason": finish}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
        }
        if request.get("stream"):
            if "tool_calls" in message:
                message["tool_calls"][0]["index"] = 0
            response.update(
                object="chat.completion.chunk",
                choices=[{"index": 0, "delta": message, "finish_reason": None}],
            )
            body = "data: " + json.dumps(response) + "\n\n"
            response["choices"] = [{"index": 0, "delta": {}, "finish_reason": finish}]
            body += "data: " + json.dumps(response) + "\n\ndata: [DONE]\n\n"
            self.respond(body.encode(), "text/event-stream")
        else:
            self.respond(response)

    def respond(self, body, content_type="application/json"):
        if not isinstance(body, bytes):
            body = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


# Hermes's first-contact note; its introduction would end up in the answer.
ONBOARDING_NOTE = "This is the user's very first message ever."


def stop_runtime_processes(runtime, timeout=10):
    """Kill every live process started for this runtime, found by its environment."""
    marker = f"ARCHESTRA_AGENT_RUNTIME_DIR={runtime}".encode()
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        live = []
        for entry in Path("/proc").iterdir():
            if not entry.name.isdigit() or int(entry.name) == os.getpid():
                continue
            try:
                # The field after "(comm)" is the state; zombies hold no files.
                if (entry / "stat").read_text().rsplit(")", 1)[1].split()[0] == "Z":
                    continue
                if marker in (entry / "environ").read_bytes().split(b"\0"):
                    live.append(int(entry.name))
            except (OSError, ValueError, IndexError):
                continue
        if not live:
            return
        for pid in live:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        time.sleep(0.1)
    raise AssertionError(f"Processes for {runtime} outlived SIGKILL")


def hermes_errors(runtime):
    # Hermes logs MCP discovery and SDK import failures here, not on screen.
    log = runtime / "hermes" / "logs" / "errors.log"
    return "\n--- Hermes errors.log ---\n" + log.read_text(errors="replace")[-4000:] if log.exists() else ""


def count_answers(entries):
    return sum(
        entry.get("role") == "assistant" and entry.get("text") == "STARTUP_OK"
        for entry in entries
    )


if __name__ == "__main__":
    unittest.main()
