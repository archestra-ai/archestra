import importlib.util
import io
from pathlib import Path
import tarfile
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location("docs_refresh_apply", Path(__file__).with_name("docs_refresh_apply.py"))
module = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(module)

PNG = b"RIFF\x10\x00\x00\x00WEBPVP8 " + b"0" * 8
RUN = "https://github.com/archestra-ai/archestra/actions/runs/123"
PAGE = Path(__file__).parents[2] / "docs/pages/admin/performance-benchmarks.md"


def archive(directory, entries):
    path = Path(directory) / "screenshots.tar"
    with tarfile.open(path, "w") as tar:
        for name, data, kind in entries:
            info = tarfile.TarInfo(name)
            info.type = kind
            info.size = len(data)
            if kind == tarfile.SYMTYPE:
                info.linkname = "/etc/passwd"
            tar.addfile(info, io.BytesIO(data))
    return path


class ApplyTest(unittest.TestCase):
    def run_apply(self, entries, prepare=None):
        with tempfile.TemporaryDirectory() as directory:
            checkout = Path(directory) / "checkout"
            checkout.mkdir()
            if prepare:
                prepare(checkout)
            count = module.apply(archive(directory, entries), checkout)
            return count, sorted(str(p.relative_to(checkout)) for p in checkout.rglob("*") if p.is_file())

    def test_screenshots_land_under_the_screenshots_directory(self):
        count, files = self.run_apply([
            ("docs/assets/automated_screenshots/chat.webp", PNG, tarfile.REGTYPE),
            ("docs/assets/automated_screenshots/admin/roles.webp", PNG, tarfile.REGTYPE),
        ])
        self.assertEqual(count, 2)
        self.assertEqual(files, ["docs/assets/automated_screenshots/admin/roles.webp",
                                 "docs/assets/automated_screenshots/chat.webp"])

    def test_an_empty_archive_changes_nothing(self):
        self.assertEqual(self.run_apply([]), (0, []))

    def test_anything_else_in_the_archive_is_refused(self):
        for name, data, kind in [
            ("docs/assets/automated_screenshots/../../../.github/workflows/x.webp", PNG, tarfile.REGTYPE),
            ("/etc/x.webp", PNG, tarfile.REGTYPE),
            (".github/workflows/ci.yml", b"on: push", tarfile.REGTYPE),
            ("docs/pages/index.md", b"# hi", tarfile.REGTYPE),
            ("docs/assets/automated_screenshots/run.sh", b"#!/bin/sh", tarfile.REGTYPE),
            ("docs/assets/automated_screenshots/fake.webp", b"<svg/>", tarfile.REGTYPE),
            ("docs/assets/automated_screenshots/link.webp", b"", tarfile.SYMTYPE),
            ("docs/assets/automated_screenshots/.hidden/x.webp", PNG, tarfile.REGTYPE),
            ("docs/assets/automated_screenshots", b"", tarfile.DIRTYPE),
        ]:
            with self.assertRaises(module.Failure, msg=name):
                self.run_apply([(name, data, kind)])

    def test_a_linked_directory_in_the_checkout_is_not_written_through(self):
        def prepare(checkout):
            (checkout / "docs/assets").mkdir(parents=True)
            (checkout / "elsewhere").mkdir()
            (checkout / "docs/assets/automated_screenshots").symlink_to(checkout / "elsewhere")
        with self.assertRaises(module.Failure):
            self.run_apply([("docs/assets/automated_screenshots/chat.webp", PNG, tarfile.REGTYPE)], prepare)


class DescribeTest(unittest.TestCase):
    def test_the_description_carries_the_comparison_table_and_the_run(self):
        body = module.describe(PAGE, "12", "true", RUN)
        self.assertIn("- Screenshots: 12 changed.", body)
        self.assertIn("| Proxy | Median Added Time to First Token |", body)
        self.assertIn("| Archestra | ", body)
        self.assertTrue(body.endswith(f"[Workflow run]({RUN})\n"))
        self.assertLess(len(body.split("\n")), 20)

    def test_an_unfinished_benchmark_and_unchanged_screenshots_are_said_plainly(self):
        body = module.describe(PAGE, "0", "false", RUN)
        self.assertIn("- Screenshots: none changed.", body)
        self.assertIn("not updated; the measurement did not finish", body)
        self.assertNotIn("| Proxy |", body)

    def test_a_failed_capture_is_not_reported_as_no_change(self):
        self.assertIn("- Screenshots: not updated; the capture failed.", module.describe(PAGE, "failed", "true", RUN))

    def test_unexpected_arguments_are_refused(self):
        for images, tables, run in [("many", "true", RUN), ("1", "yes", RUN), ("1", "true", "https://example.com/x")]:
            with self.assertRaises(module.Failure):
                module.describe(PAGE, images, tables, run)


if __name__ == "__main__":
    unittest.main()
