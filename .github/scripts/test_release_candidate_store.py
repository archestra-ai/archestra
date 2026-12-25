"""The candidate store keeps scanned archives by digest and returns only those bytes."""

import hashlib
import importlib.util
import io
from pathlib import Path
import tempfile
import unittest
import urllib.error

SPEC = importlib.util.spec_from_file_location("release_candidate_store", Path(__file__).with_name("release-candidate-store.py"))
STORE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(STORE)
PAYLOAD = b"scanned archive bytes"
DIGEST = "sha256:" + hashlib.sha256(PAYLOAD).hexdigest()
RECORD = {"run_id": "12", "run_attempt": "2", "image": "sandbox-base", "arch": "arm64", "archive_digest": DIGEST}
NAME = f"12-2/sandbox-base-arm64/sha256-{DIGEST[7:]}.oci.tar"


class Response(io.BytesIO):
    pass


def http_error(code):
    return urllib.error.HTTPError("https://storage.test", code, "error", {}, None)


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.archive = self.root / "image.oci.tar"
        self.archive.write_bytes(PAYLOAD)

    def test_objects_are_named_by_scan_job_and_digest(self):
        self.assertEqual(STORE.object_name(RECORD), NAME)
        for key, value in (("archive_digest", "sha256:abc"), ("archive_digest", DIGEST + "/../x"),
                           ("run_id", "12/../1"), ("run_attempt", ""), ("image", "../platform"), ("arch", "Arm64")):
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                STORE.object_name(RECORD | {key: value})

    def test_put_is_create_only_and_checks_the_digest(self):
        requests = []

        def opener(request, timeout):
            requests.append(request)
            return Response()
        self.assertTrue(STORE.put(RECORD, self.archive, "token", opener))
        self.assertIn("ifGenerationMatch=0", requests[0].full_url)
        self.assertIn("name=" + NAME.replace("/", "%2F"), requests[0].full_url)
        self.assertEqual(requests[0].get_header("Authorization"), "Bearer token")

        def exists(request, timeout):
            raise http_error(412)
        self.assertFalse(STORE.put(RECORD, self.archive, "token", exists))
        with self.assertRaises(ValueError):
            STORE.put(RECORD | {"archive_digest": "sha256:" + "0" * 64}, self.archive, "token", opener)

        def denied(request, timeout):
            raise http_error(403)
        with self.assertRaises(urllib.error.HTTPError):
            STORE.put(RECORD, self.archive, "token", denied)

    def test_get_returns_only_the_recorded_bytes(self):
        destination = self.root / "out.tar"
        STORE.get(RECORD, destination, "token", 1024, lambda request, timeout: Response(PAYLOAD))
        self.assertEqual(destination.read_bytes(), PAYLOAD)
        with self.assertRaisesRegex(ValueError, "differ"):
            STORE.get(RECORD, destination, "token", 1024, lambda request, timeout: Response(b"swapped"))
        self.assertFalse(destination.exists())
        with self.assertRaisesRegex(ValueError, "too large"):
            STORE.get(RECORD, destination, "token", 4, lambda request, timeout: Response(PAYLOAD))

        def missing(request, timeout):
            raise http_error(404)
        with self.assertRaisesRegex(ValueError, "HTTP 404"):
            STORE.get(RECORD, destination, "token", 1024, missing)


if __name__ == "__main__":
    unittest.main()
