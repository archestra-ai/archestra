"""desktop-version.py, the triggers of build-desktop.yml, and the desktop release-please config."""

import importlib.util
import json
from pathlib import Path
import re
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = Path(__file__).with_name("desktop-version.py")
SPEC = importlib.util.spec_from_file_location("desktop_version", SCRIPT)
version = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(version)
CONFIG = ROOT / ".github/release-please/desktop/release-please-config.json"
MANIFEST = ROOT / ".github/release-please/desktop/.release-please-manifest.json"
PLATFORM_CONFIG = ROOT / ".github/release-please/release-please-config.json"


class VersionTests(unittest.TestCase):
    def test_package_version_is_read_from_the_package_table(self):
        manifest = '[workspace]\n[package]\nname = "archestra_desktop"\nversion = "0.3.1"\n'
        self.assertEqual(version.package_version(manifest), "0.3.1")

    def test_a_manifest_without_a_literal_version_is_an_error(self):
        for manifest in ('[package]\nname = "x"\n', '[package]\nversion.workspace = true\n'):
            with self.subTest(manifest=manifest), self.assertRaises(ValueError):
                version.package_version(manifest)

    def test_the_script_prints_the_repository_version(self):
        printed = subprocess.run(["python3", str(SCRIPT)], check=True, capture_output=True, text=True).stdout
        self.assertEqual(printed.strip(), version.package_version((ROOT / version.MANIFEST).read_text()))


class TriggerTests(unittest.TestCase):
    def test_only_a_version_change_on_main_starts_a_release(self):
        workflow = (ROOT / ".github/workflows/build-desktop.yml").read_text()
        triggers = workflow.split("\non:\n", 1)[1].split("\npermissions:", 1)[0]
        self.assertEqual(re.findall(r"^  ([a-z_]+):", triggers, re.M), ["push", "workflow_dispatch"])
        self.assertEqual(re.findall(r'^      - "(.*)"$', triggers, re.M),
                         [version.MANIFEST, ".github/workflows/build-desktop.yml"])


class ReleasePleaseConfigTests(unittest.TestCase):
    def setUp(self):
        self.config = json.loads(CONFIG.read_text())
        self.package = self.config["packages"]["platform/desktop"]

    def test_the_release_pull_request_releases_the_tag_the_build_publishes(self):
        self.assertEqual(f"{self.package['component']}-v", version.TAG_PREFIX)
        self.assertTrue(self.package["include-component-in-tag"] and self.package["include-v-in-tag"])
        # The scope is written out: release-please puts a space before
        # ${component} ("release${component}"), which would make the title
        # "chore( archestra-desktop): ...". build-desktop.yml finds the merged
        # release pull request by this title.
        self.assertEqual(self.package["pull-request-title-pattern"],
                         f"chore({self.package['component']}): release ${{version}}")
        workflow = (ROOT / ".github/workflows/build-desktop.yml").read_text()
        self.assertIn('"chore(archestra-desktop): release ${VERSION}"', workflow.replace('\\"', '"'))
        # Below 1.0 a feature raises the patch and a breaking change the minor.
        self.assertTrue(self.package["bump-minor-pre-major"] and self.package["bump-patch-for-minor-pre-major"])
        # build-desktop.yml creates the tag and the release, not release-please.
        self.assertTrue(self.package["skip-github-release"])
        self.assertEqual(self.package["release-type"], "rust")

    def test_the_manifest_holds_the_version_of_cargo_toml(self):
        self.assertEqual(json.loads(MANIFEST.read_text()),
                         {"platform/desktop": version.package_version((ROOT / version.MANIFEST).read_text())})

    def test_the_desktop_track_has_labels_of_its_own(self):
        # A pending desktop release must not hold back a platform release
        # pull request (release-please waits on merged PRs with its pending
        # label), and build-desktop.yml moves exactly these labels.
        self.assertEqual(self.config["label"], "autorelease(desktop): pending")
        self.assertEqual(self.config["release-label"], "autorelease(desktop): tagged")
        workflow = (ROOT / ".github/workflows/build-desktop.yml").read_text()
        self.assertIn(f'PENDING: "{self.config["label"]}"', workflow)
        self.assertIn(f'TAGGED: "{self.config["release-label"]}"', workflow)
        self.assertNotIn("label", json.loads(PLATFORM_CONFIG.read_text()))

    def test_the_platform_track_leaves_the_desktop_commits_out(self):
        platform = json.loads(PLATFORM_CONFIG.read_text())["packages"]["platform"]
        self.assertIn("platform/desktop", platform["exclude-paths"])


if __name__ == "__main__":
    unittest.main()
