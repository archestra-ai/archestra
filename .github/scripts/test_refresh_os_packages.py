"""refresh-os-packages.py moves the OS_PACKAGES_REFRESHED date forward in the
release image Dockerfiles, and nothing else."""
import contextlib
import datetime
import importlib.util
import io
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("refresh_os_packages", ROOT / ".github/scripts/refresh-os-packages.py")
REFRESH = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(REFRESH)

TODAY = datetime.date(2026, 12, 14)
STAGE = """FROM example AS base
ARG TARGETARCH
ARG OS_PACKAGES_REFRESHED={date}
RUN apt-get update && apt-get install -y curl
"""


class RefreshOsPackagesTest(unittest.TestCase):
    def run_in(self, files, argv=()):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name, text in files.items():
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text(text)
            with contextlib.redirect_stdout(io.StringIO()) as output:
                changes = REFRESH.main(["refresh-os-packages.py", *argv], root=root, today=TODAY)
            return changes, output.getvalue(), {name: (root / name).read_text() for name in files}

    def test_moves_every_declaration_to_today(self):
        changes, output, files = self.run_in({
            "platform/Dockerfile": STAGE.format(date="2026-12-06"),
            "platform/docker_images/agent/Dockerfile": STAGE.format(date="2026-11-30"),
        })
        self.assertEqual(files["platform/Dockerfile"], STAGE.format(date="2026-12-14"))
        self.assertEqual(files["platform/docker_images/agent/Dockerfile"], STAGE.format(date="2026-12-14"))
        self.assertEqual(len(changes), 2)
        self.assertIn("platform/Dockerfile 2026-12-06 -> 2026-12-14", output)

    def test_current_date_prints_nothing(self):
        changes, output, _ = self.run_in({"platform/Dockerfile": STAGE.format(date="2026-12-14")})
        self.assertEqual((changes, output), ([], ""))

    def test_release_line_without_the_declaration_is_untouched(self):
        text = "FROM example\nRUN apt-get install -y curl\n"
        changes, output, files = self.run_in({"platform/Dockerfile": text})
        self.assertEqual((changes, output, files["platform/Dockerfile"]), ([], "", text))

    def test_never_moves_a_date_back(self):
        text = STAGE.format(date="2026-12-20")
        changes, _, files = self.run_in({"platform/Dockerfile": text})
        self.assertEqual((changes, files["platform/Dockerfile"]), ([], text))

    def test_explicit_date(self):
        _, _, files = self.run_in({"platform/Dockerfile": STAGE.format(date="2026-12-06")}, ["--date", "2026-12-15"])
        self.assertEqual(files["platform/Dockerfile"], STAGE.format(date="2026-12-15"))

    def test_rejects_a_malformed_date(self):
        with self.assertRaises(SystemExit):
            self.run_in({"platform/Dockerfile": STAGE.format(date="2026-12-06")}, ["--date", "next week"])

    def test_every_listed_dockerfile_declares_it_once(self):
        for name in REFRESH.DOCKERFILES:
            with self.subTest(name):
                self.assertEqual(len(REFRESH.DECLARATION.findall((ROOT / name).read_text())), 1)


if __name__ == "__main__":
    unittest.main()
