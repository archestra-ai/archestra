"""Exercise the dev VM's stack scripts where they decide something without a
VM: the database names postgres.sh accepts, and what idle-watch.sh counts as
use of a stack. The backend's metrics endpoint is a real local HTTP server."""

from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import subprocess
import threading
import unittest


ROOT = Path(__file__).resolve().parents[2]
POSTGRES = ROOT / "dev-vm" / "postgres.sh"
IDLE_WATCH = ROOT / "dev-vm" / "idle-watch.sh"

METRICS = """\
# TYPE http_request_duration_seconds histogram
http_request_duration_seconds_bucket{le="0.5",method="GET",route="/api/agents",status_code="200"} 9
http_request_duration_seconds_count{method="GET",route="/api/agents",status_code="200"} 7
http_request_duration_seconds_count{method="POST",route="/v1/mcp",status_code="200"} 5
http_request_duration_seconds_count{method="GET",route="/",status_code="307"} 400
http_request_duration_seconds_count{method="GET",route="/.well-known/oauth-authorization-server",status_code="200"} 400
"""


METRICS_BODY = METRICS.encode()


def run(script, *args):
    return subprocess.run(
        ["bash", str(script), *args], capture_output=True, text=True, check=False
    )


def watch(function, *args):
    """Call one function of idle-watch.sh, which does not start its loop when sourced."""
    return subprocess.run(
        ["bash", "-c", 'source "$1"; shift; "$@"', "_", str(IDLE_WATCH), function, *args],
        capture_output=True,
        text=True,
        check=False,
    )


class StackDatabase(unittest.TestCase):
    def test_a_stack_connects_to_the_database_named_for_its_number(self):
        result = run(POSTGRES, "url", "archestra_stack_3")
        self.assertEqual(
            result.stdout.strip(),
            "postgresql://archestra:archestra_dev_password@localhost:5432/archestra_stack_3?schema=public",
        )

    def test_only_a_stacks_database_can_be_named(self):
        for name in ("postgres", "archestra_dev", "archestra_stack_1; drop database postgres", "archestra_stack_A"):
            for command in ("url", "createdb", "dropdb"):
                result = run(POSTGRES, command, name)
                self.assertNotEqual(result.returncode, 0, (command, name))
                self.assertIn("not a stack's database", result.stderr)


class IdleWatch(unittest.TestCase):
    def setUp(self):
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200 if self.path == "/metrics" else 404)
                self.end_headers()
                self.wfile.write(METRICS_BODY)

            def log_message(self, *args):
                pass

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def test_requests_count_use_and_not_a_clients_discovery_probes(self):
        result = watch("requests", str(self.server.server_port))
        self.assertEqual(result.stdout, "12")

    def test_a_backend_nobody_has_used_counts_zero(self):
        global METRICS_BODY
        METRICS_BODY = b"# no request yet\n"
        self.addCleanup(globals().__setitem__, "METRICS_BODY", METRICS.encode())
        self.assertEqual(watch("requests", str(self.server.server_port)).stdout, "0")

    def test_a_backend_that_does_not_answer_has_no_count(self):
        port = self.server.server_port
        self.server.shutdown()
        self.server.server_close()
        self.assertEqual(watch("requests", str(port)).stdout, "")


if __name__ == "__main__":
    unittest.main()
