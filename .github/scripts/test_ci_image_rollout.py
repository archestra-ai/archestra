import importlib.util
import json
import os
import subprocess
import tempfile
import time
import unittest
from pathlib import Path


SCRIPTS = Path(__file__).parent


class ImageReuseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.output = self.root / "output"
        self.marker = self.root / "tagged"

        self.git("init", "-q")
        self.git("config", "user.email", "ci@example.test")
        self.git("config", "user.name", "CI")
        context = self.repo / "platform/docker_images/p4_shim"
        context.mkdir(parents=True)
        (context / "Dockerfile").write_text("FROM scratch\n")
        agent = self.repo / "platform/docker_images/agent"
        agent.mkdir()
        (agent / "Dockerfile").write_text("FROM scratch AS agent-test\n")
        shared = self.repo / "platform/backend/src/static/workspace-files.py"
        shared.parent.mkdir(parents=True)
        shared.write_text("print('agent helper')\n")
        self.git("add", ".")
        self.git("commit", "-qm", "initial image")
        self.previous_sha = self.git("rev-parse", "HEAD").stdout.strip()

        (self.repo / "unrelated.txt").write_text("change elsewhere\n")
        self.git("add", ".")
        self.git("commit", "-qm", "unrelated change")
        self.current_sha = self.git("rev-parse", "HEAD").stdout.strip()

        (self.bin / "docker").write_text(
            "#!/bin/bash\n"
            "if [[ \"$3\" == create ]]; then touch \"$FAKE_TAG_MARKER\"; [[ \"${FAKE_TAG_FAIL:-}\" == 1 ]] && exit 1; exit 0; fi\n"
            "if [[ \"$4\" == *\":${SOURCE_VERSION}\" && \"${FAKE_SOURCE_MISSING:-}\" == 1 ]]; then exit 1; fi\n"
            "if [[ -n \"${FAKE_MISSING_TAGS:-}\" && \" ${FAKE_MISSING_TAGS} \" == *\" ${4##*:} \"* ]]; then exit 1; fi\n"
            "if [[ \"$4\" == *\":${VERSION}\" && \"${FAKE_TARGET_MISMATCH:-}\" == 1 ]]; then\n"
            "  printf '{\"digest\":\"sha256:%064d\"}\\n' 2\n"
            "else\n"
            "  printf '{\"digest\":\"sha256:%064d\"}\\n' 1\n"
            "fi\n"
        )
        (self.bin / "gh").write_text(
            "#!/usr/bin/env python3\n"
            "import datetime, json, os, sys\n"
            "assert sys.argv[1:2] == ['api']\n"
            "assert 'container/ci%2Fp4-shim/versions?' in sys.argv[2]\n"
            "if os.environ.get('FAKE_METADATA_MISSING') == '1': sys.exit(1)\n"
            "created = '2000-01-01T00:00:00Z' if os.environ.get('FAKE_OLD_IMAGE') == '1' else datetime.datetime.now(datetime.timezone.utc).isoformat()\n"
            "created = os.environ.get('FAKE_CREATION_TIME', created)\n"
            "print(json.dumps([{'name': 'sha256:' + '1'.zfill(64), 'created_at': created}]))\n"
        )
        for command in ("docker", "gh"):
            (self.bin / command).chmod(0o755)

    def git(self, *args):
        return subprocess.run(
            ["git", *args], cwd=self.repo, text=True, capture_output=True, check=True
        )

    def reuse(self, paths=None, **overrides):
        env = os.environ | {
            "PATH": f"{self.bin}:{os.environ['PATH']}",
            "IMAGE": "ghcr.io/archestra-ai/ci/p4-shim",
            "SOURCE_VERSION": self.previous_sha,
            "VERSION": self.current_sha,
            "REUSE_PATHS": json.dumps(
                paths or ["platform/docker_images/p4_shim"]
            ),
            "MAX_AGE_DAYS": "7",
            "GITHUB_OUTPUT": str(self.output),
            "FAKE_TAG_MARKER": str(self.marker),
        } | overrides
        return subprocess.run(
            ["bash", str(SCRIPTS / "reuse-unchanged-image.sh")],
            cwd=self.repo,
            env=env,
            text=True,
            capture_output=True,
            check=True,
        )

    def test_unchanged_context_reuses_verified_digest(self):
        self.reuse()
        self.assertTrue(self.marker.exists())
        self.assertEqual(self.output.read_text(), "reused=true\n")

    def test_release_tag_reuses_the_same_source_commit(self):
        self.reuse(VERSION="1.4.0-rc.7")
        self.assertEqual(self.output.read_text(), "reused=true\n")

    def test_missing_invalid_or_future_creation_time_builds_instead(self):
        for timestamp in ("", "not-a-date", "2026-01-01T00:00:00", "2999-01-01T00:00:00Z"):
            with self.subTest(timestamp=timestamp):
                self.reuse(FAKE_CREATION_TIME=timestamp)
                self.assertFalse(self.marker.exists())
                self.assertFalse(self.output.exists())

    def test_image_outside_the_ci_namespace_builds_instead(self):
        for image in ("docker.io/example/p4-shim", "ghcr.io/archestra-ai/p4-shim",
                      "europe-west1-docker.pkg.dev/example-project/images/p4-shim"):
            with self.subTest(image=image):
                self.reuse(IMAGE=image)
                self.assertFalse(self.marker.exists())
                self.assertFalse(self.output.exists())

    def test_agent_helper_is_a_build_dependency(self):
        helper = self.repo / "platform/backend/src/static/workspace-files.py"
        helper.write_text("print('changed agent helper')\n")
        self.git("add", ".")
        self.git("commit", "-qm", "change shared agent helper")
        self.reuse(paths=["platform/docker_images/agent", "platform/backend/src/static/workspace-files.py"])
        self.assertFalse(self.marker.exists())
        self.assertFalse(self.output.exists())

    def test_changed_context_builds_instead(self):
        context_file = self.repo / "platform/docker_images/p4_shim/Dockerfile"
        context_file.write_text("FROM scratch\nCOPY changed /changed\n")
        self.git("add", ".")
        self.git("commit", "-qm", "change image")
        self.reuse()
        self.assertFalse(self.marker.exists())
        self.assertFalse(self.output.exists())

    def test_changed_build_recipe_builds_instead(self):
        recipe = self.repo / ".github/actions/build-docker-image/action.yml"
        recipe.parent.mkdir(parents=True)
        recipe.write_text("name: New build recipe\n")
        self.git("add", ".")
        self.git("commit", "-qm", "change build recipe")
        self.reuse()
        self.assertFalse(self.marker.exists())
        self.assertFalse(self.output.exists())

    def test_missing_source_image_builds_instead(self):
        self.reuse(FAKE_SOURCE_MISSING="1")
        self.assertFalse(self.marker.exists())
        self.assertFalse(self.output.exists())

    def commit(self, path, text, message):
        file = self.repo / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text)
        self.git("add", ".")
        self.git("commit", "-qm", message)
        return self.git("rev-parse", "HEAD").stdout.strip()

    def test_cancelled_build_falls_back_to_the_newest_commit_with_an_image(self):
        # current_sha has an image; the commit after it lost its build to a newer one.
        cancelled = self.commit("elsewhere.txt", "no image built\n", "cancelled build")
        head = self.commit("later.txt", "head\n", "head")
        result = self.reuse(SOURCE_VERSION=cancelled, VERSION=head, FAKE_MISSING_TAGS=cancelled, SEARCH_DEPTH="5")
        self.assertIn(f"comparing with {self.current_sha}", result.stdout)
        self.assertEqual(self.output.read_text(), "reused=true\n")

    def test_fallback_still_builds_when_inputs_changed_since_that_commit(self):
        cancelled = self.commit("platform/docker_images/p4_shim/Dockerfile", "FROM scratch\nCOPY x /x\n", "change image")
        self.commit("later.txt", "head\n", "head")
        self.reuse(SOURCE_VERSION=cancelled, FAKE_MISSING_TAGS=cancelled, SEARCH_DEPTH="5")
        self.assertFalse(self.output.exists())

    def test_no_search_without_a_depth(self):
        cancelled = self.commit("elsewhere.txt", "no image built\n", "cancelled build")
        self.commit("later.txt", "head\n", "head")
        self.reuse(SOURCE_VERSION=cancelled, FAKE_MISSING_TAGS=cancelled)
        self.assertFalse(self.output.exists())

    def test_agent_change_rebuilds_only_the_targets_it_reaches(self):
        self.commit("platform/docker_images/agent/bin/archestra-kimi-hook", "#!/bin/sh\n", "change kimi")
        paths = ["platform/docker_images/agent"]
        self.reuse(paths=paths, REUSE_TARGET="agent-kimi")
        self.assertFalse(self.output.exists())
        result = self.reuse(paths=paths, REUSE_TARGET="agent-codex")
        self.assertIn("not for agent-codex", result.stdout)
        self.assertEqual(self.output.read_text(), "reused=true\n")

    def test_shared_agent_input_rebuilds_every_target(self):
        self.commit("platform/docker_images/agent/entrypoint.sh", "#!/bin/sh\n", "change shared agent file")
        self.reuse(paths=["platform/docker_images/agent"], REUSE_TARGET="agent-codex")
        self.assertFalse(self.output.exists())

    def test_invalid_agent_target_builds_instead(self):
        self.reuse(REUSE_TARGET="../agent")
        self.assertFalse(self.output.exists())

    def test_missing_metadata_or_stale_image_builds_instead(self):
        for override in ({"FAKE_METADATA_MISSING": "1"}, {"FAKE_OLD_IMAGE": "1"}):
            with self.subTest(override=override):
                self.reuse(**override)
                self.assertFalse(self.marker.exists())
                self.assertFalse(self.output.exists())

    def test_invalid_dependency_paths_build_instead(self):
        self.reuse(REUSE_PATHS='["../outside"]')
        self.assertFalse(self.marker.exists())
        self.assertFalse(self.output.exists())

    def test_failed_tag_or_wrong_digest_builds_instead(self):
        for override in ({"FAKE_TAG_FAIL": "1"}, {"FAKE_TARGET_MISMATCH": "1"}):
            with self.subTest(override=override):
                self.reuse(**override)
                self.assertFalse(self.output.exists())


class RolloutTimelineTests(unittest.TestCase):
    def test_profiler_records_resource_transitions_until_stopped(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            counter = root / "counter"
            kubectl = root / "kubectl"
            kubectl.write_text(
                "#!/bin/bash\n"
                "count=0\n"
                "[[ -f \"$FAKE_COUNTER\" ]] && read -r count < \"$FAKE_COUNTER\"\n"
                "count=$((count + 1))\n"
                # The polling thread must see a complete counter, including on its first read.
                "echo \"$count\" > \"$FAKE_COUNTER.tmp\"\n"
                "mv \"$FAKE_COUNTER.tmp\" \"$FAKE_COUNTER\"\n"
                "if [[ $count -eq 1 ]]; then state='\"active\":1'; "
                "else state='\"succeeded\":1'; fi\n"
                "printf '{\"items\":[{\"kind\":\"Job\",\"metadata\":"
                "{\"name\":\"test-migrate\",\"uid\":\"123\"},"
                "\"status\":{%s}}]}\\n' \"$state\"\n"
            )
            kubectl.chmod(0o755)
            process = subprocess.Popen(
                [
                    "python3",
                    "-u",
                    str(SCRIPTS / "profile-helm-rollout.py"),
                    "--namespace",
                    "test",
                    "--release",
                    "test",
                    "--interval",
                    "0.01",
                ],
                env=os.environ
                | {"PATH": f"{root}:{os.environ['PATH']}", "FAKE_COUNTER": str(counter)},
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                deadline = time.monotonic() + 3
                while time.monotonic() < deadline:
                    if counter.exists() and int(counter.read_text()) >= 3:
                        break
                    time.sleep(0.01)
                else:
                    self.fail("profiler did not poll kubectl three times")
            finally:
                process.terminate()
            stdout, stderr = process.communicate(timeout=5)
            self.assertEqual(stderr, "")
            self.assertIn("active=1 succeeded=0", stdout)
            self.assertIn("active=0 succeeded=1", stdout)
            self.assertIn("Helm command finished", stdout)

    def test_states_distinguish_migration_pull_and_ready_rollout(self):
        spec = importlib.util.spec_from_file_location(
            "profile_helm_rollout", SCRIPTS / "profile-helm-rollout.py"
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)

        self.assertEqual(
            module.describe({"kind": "Job", "status": {"active": 1}}),
            "active=1 succeeded=0 failed=0",
        )
        self.assertEqual(
            module.describe(
                {
                    "kind": "Pod",
                    "status": {
                        "phase": "Pending",
                        "containerStatuses": [
                            {
                                "name": "web",
                                "ready": False,
                                "state": {"waiting": {"reason": "ImagePullBackOff"}},
                            }
                        ],
                    },
                }
            ),
            "phase=Pending ready=0/1 waiting=web:ImagePullBackOff",
        )
        self.assertEqual(
            module.describe(
                {
                    "kind": "Deployment",
                    "spec": {"replicas": 4},
                    "status": {"updatedReplicas": 4, "readyReplicas": 3, "availableReplicas": 3},
                }
            ),
            "updated=4 ready=3 available=3/4",
        )


if __name__ == "__main__":
    unittest.main()
