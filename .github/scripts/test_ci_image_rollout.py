import datetime as dt
import hashlib
import importlib.util
import io
import json
import os
import subprocess
import tarfile
import tempfile
import time
import unittest
from unittest import mock
import zipfile
from pathlib import Path


SCRIPTS = Path(__file__).parent


SPEC = importlib.util.spec_from_file_location("staging", SCRIPTS / "staging-images.py")
staging = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(staging)


class StagingInputsTests(unittest.TestCase):
    def test_staging_excludes_only_the_quickstart_image_from_the_release(self):
        sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=SCRIPTS, text=True).strip()
        release = {row["image"] for row in staging.handoff.inventory(sha)["include"]}
        self.assertIn("platform", release)
        self.assertIn("platform-slim", release)
        self.assertEqual(staging.inventory(sha), sorted(release - {"platform"}))

    def deploys(self, *paths):
        return any(map(staging.affects_staging, paths))

    def test_pushes_outside_the_image_and_chart_skip_staging(self):
        self.assertFalse(self.deploys("platform/e2e-tests/suite.ts", "platform/desktop/src/main.rs",
                                      "platform/tools/docs-screenshots/capture.ts", "platform/shared/foo.test.ts",
                                      "platform/frontend/src/page.test.tsx", ".github/workflows/on-pull-requests.yml",
                                      "platform/helm/archestra/tests/example_test.yaml", "platform/benchmarks/run.mjs",
                                      "platform/dev/RELEASE.md", "platform/AGENTS.md", ".github/workflows/build-desktop.yml",
                                      ".github/actions/run-e2e-tests/action.yml", ".github/actions/post-failure-alert/action.yml",
                                      ".github/scripts/test_queue_job_inputs.py", "docs/README.md"))

    def test_one_deployable_file_in_a_batch_is_enough(self):
        for path in ("platform/backend/src/server.ts", "platform/frontend/src/page.tsx",
                     "platform/desktop/release.lock.json", "platform/.dockerignore", "platform/Dockerfile",
                     "platform/helm/archestra/values.yaml", "platform/docker_images/agent/Dockerfile",
                     ".github/workflows/build-native-multi-arch-image.yml", ".github/actions/build-docker-image/action.yml",
                     ".github/workflows/build-agent-catalog-images.yml", ".github/actions/setup-docker-builder/action.yml",
                     ".github/scripts/reuse-unchanged-image.sh", ".github/workflows/on-commits-to-main.yml"):
            with self.subTest(path=path):
                self.assertTrue(self.deploys("platform/e2e-tests/test.ts", path))

    def test_batched_changes_and_renames_are_compared_as_complete_git_trees(self):
        with tempfile.TemporaryDirectory() as tmp:
            def git(*args):
                return subprocess.check_output(["git", "-c", "user.name=CI", "-c", "user.email=ci@example.com",
                                                *args], cwd=tmp, text=True).strip()
            git("init", "-q")
            path = Path(tmp, "platform/backend/server.ts")
            path.parent.mkdir(parents=True)
            path.write_text("hello")
            git("add", ".")
            git("commit", "-qm", "initial")
            base = git("rev-parse", "HEAD")
            path.rename(path.with_suffix(".test.ts"))
            git("add", ".")
            git("commit", "-qm", "rename into tests")
            middle = git("rev-parse", "HEAD")
            for i in range(310):
                Path(tmp, f"docs-{i}.md").write_text("unrelated")
            git("add", ".")
            git("commit", "-qm", "docs")
            head = git("rev-parse", "HEAD")
            with mock.patch.dict(os.environ, GIT_DIR=str(Path(tmp, ".git"))):
                self.assertTrue(staging.changed(base, head))
                self.assertFalse(staging.changed(middle, head))
                with self.assertRaises(ValueError):
                    staging.changed("main", head)
                for sha, deploy in [(base, "false"), (middle, "true"), (head, "true")]:
                    output = subprocess.check_output(
                        ["python3", str(SCRIPTS / "staging-images.py"), "current"], text=True,
                        env=os.environ | {"GITHUB_REPOSITORY": staging.REPOSITORY, "GITHUB_EVENT_NAME": "push",
                                          "GITHUB_SHA": sha, "MAIN_SHA": head})
                    self.assertEqual(output.strip(), f"deploy={deploy}")


class StagingAssetTests(unittest.TestCase):
    def test_selects_only_the_final_amd64_layer_and_handles_older_images(self):
        sha = "a" * 40
        index, amd64, assets = ("sha256:" + c * 64 for c in "bcd")
        layer = {"digest": assets, "size": 12000, "mediaType": "application/vnd.oci.image.layer.v1.tar+gzip"}
        manifests = {
            index: {"manifests": [{"platform": {"os": "unknown", "architecture": "unknown"}},
                                  {"platform": {"os": "linux", "architecture": "arm64"}},
                                  {"platform": {"os": "linux", "architecture": "amd64"}, "digest": amd64}]},
            amd64: {"layers": [{"digest": "previous-assets"}, layer]},
        }

        def read(*args):
            self.assertEqual(args[:4], ("docker", "buildx", "imagetools", "inspect"))
            self.assertTrue(args[4].startswith(staging.SLIM + "@"))
            return json.dumps(manifests[args[4].split("@")[1]])

        with mock.patch.object(staging.handoff, "command", side_effect=read):
            self.assertEqual(staging.previous_assets(sha, index), f"previous-assets-digest={assets}")
            with mock.patch.dict(layer, digest="latest"), self.assertRaises(ValueError):
                staging.previous_assets(sha, index)
            with mock.patch.dict(layer, size=32), mock.patch.object(staging, "inspect", return_value=amd64) as inspect:
                self.assertEqual(staging.previous_assets(sha, index), f"previous-image={staging.REGISTRY}/platform@{amd64}")
                inspect.assert_called_once_with(f"{staging.REGISTRY}/platform:{sha}")

    def test_restores_only_verified_flat_chunks_and_never_extracts_links_or_paths(self):
        data = io.BytesIO()
        prefix = "app/frontend/dist/assets/"
        with tarfile.open(fileobj=data, mode="w:gz") as layer:
            for name in ["app.js", "app.js.br", "foo.css", "foo.js.map", "../escape.js", "nested/old.js",
                         ".wh.app.js", "link.js", "/absolute.js"]:
                info = tarfile.TarInfo(prefix + name)
                if name == "link.js":
                    info.type = tarfile.SYMTYPE
                    info.linkname = "app.js"
                else:
                    info.size = 5
                layer.addfile(info, io.BytesIO(b"test!"))
        digest = "sha256:" + hashlib.sha256(data.getvalue()).hexdigest()

        def open_blob(request, timeout):
            if isinstance(request, str):
                self.assertTrue(request.startswith("https://ghcr.io/token?"))
                return io.BytesIO(b'{"token": "anonymous"}')
            self.assertEqual(request.full_url, f"https://ghcr.io/v2/archestra-ai/ci/platform-slim/blobs/{digest}")
            return io.BytesIO(data.getvalue())

        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "chunks"
            with self.assertRaises(ValueError):
                staging.restore_assets("latest", dest, opener=open_blob)
            with mock.patch.object(staging.handoff, "digest", return_value="wrong"), self.assertRaises(ValueError):
                staging.restore_assets(digest, dest, opener=open_blob)
            self.assertFalse(dest.exists())
            staging.restore_assets(digest, dest, opener=open_blob)
            self.assertEqual(sorted(p.name for p in dest.iterdir()), ["app.js", "app.js.br", "foo.css"])
            self.assertEqual((dest / "app.js").read_bytes(), b"test!")
            self.assertFalse((Path(tmp) / "escape.js").exists())


class StagingImageHandoffTests(unittest.TestCase):
    def setUp(self):
        self.sha = "a" * 40
        self.digests = {"mcp-server-base": "sha256:" + "c" * 64, "platform-slim": "sha256:" + "d" * 64}
        self.receipt = dict(sha=self.sha, run=12, attempt=2, images=self.digests.copy())
        self.run = dict(id=12, run_number=25, run_attempt=2, head_sha=self.sha, event="merge_group",
                        path=".github/workflows/platform-e2e-tests.yml", head_branch="gh-readonly-queue/main/pr-7-base",
                        repository={"full_name": staging.REPOSITORY}, head_repository={"full_name": staging.REPOSITORY})
        self.gate = dict(name="Merge E2E Test Reports", conclusion="success")
        self.artifact = dict(name="staging-images-2", id=44, expired=False, size_in_bytes=1000,
                             created_at=dt.datetime.now(dt.timezone.utc).isoformat(), digest="sha256:" + "b" * 64)
        inventory = mock.patch.object(staging, "inventory", return_value=list(self.digests))
        inventory.start()
        self.addCleanup(inventory.stop)

    def select(self):
        def request(path):
            if "/workflows/" in path:
                self.assertIn(f"event=merge_group&head_sha={self.sha}", path)
                return {"workflow_runs": [self.run]}
            if "/jobs?" in path:
                self.assertIn("/runs/12/attempts/2/jobs?", path)
                return {"jobs": [self.gate]}
            self.assertIn("/runs/12/artifacts?name=staging-images-2", path)
            return {"artifacts": [self.artifact]}

        def fetch(repository, artifact, destination):
            with zipfile.ZipFile(destination, "w") as archive:
                archive.writestr(staging.FILENAME, json.dumps(self.receipt))
        return staging.select(self.sha, request=request, fetch=fetch)

    def test_only_the_successful_main_queue_attempt_can_supply_images(self):
        self.assertEqual(self.select(), self.digests)
        for item, changes in [
            (self.run, {"event": "pull_request"}), (self.run, {"head_sha": "b" * 40}),
            (self.run, {"head_branch": "gh-readonly-queue/release/1.5/pr-7-base"}),
            (self.run, {"head_repository": {"full_name": "untrusted/fork"}}),
            (self.run, {"path": ".github/workflows/other.yml"}), (self.artifact, {"expired": True}),
            (self.artifact, {"name": "staging-images-1"}), (self.receipt, {"sha": "b" * 40}),
            (self.receipt, {"attempt": 1}), (self.receipt, {"run": 11}), (self.receipt, {"images": {}}),
            (self.receipt, {"images": self.digests | {"platform-slim": "latest"}}),
            (self.receipt, {"images": dict(self.digests, other=self.digests["platform-slim"])}),
            *((self.gate, {"conclusion": result}) for result in ("failure", "skipped", "cancelled", None)),
        ]:
            with self.subTest(changes=changes), mock.patch.dict(item, changes), self.assertRaises(ValueError):
                self.select()

    def test_queued_digests_are_promoted_without_rebuilding_or_reading_mutable_tags(self):
        def inspect(ref):
            name, tag = ref.rsplit("/", 1)[1].split(":")
            self.assertIn(tag, (f"queue-{self.sha}-12", self.sha))
            return self.digests[name]
        with mock.patch.object(staging, "inspect", side_effect=inspect), mock.patch.object(subprocess, "run") as docker:
            self.assertEqual(staging.record(self.sha, 12, 2), self.receipt)
            staging.promote(self.sha, self.select())
        for name, digest in self.digests.items():
            image = f"{staging.REGISTRY}/{name}"
            docker.assert_any_call(["docker", "buildx", "imagetools", "create", "--tag", f"{image}:{self.sha}",
                                    f"{image}@{digest}"], check=True)
        self.assertEqual(docker.call_count, len(self.digests))

    def test_mismatched_tag_after_promotion_blocks_deployment(self):
        with mock.patch.object(subprocess, "run"), mock.patch.object(staging, "inspect", return_value="sha256:" + "e" * 64):
            with self.assertRaisesRegex(ValueError, "differs"):
                staging.promote(self.sha, self.digests)

    def test_cache_is_optional_and_bound_to_the_last_published_platform_digest(self):
        cache = "sha256:" + "e" * 64
        platform = self.digests["platform-slim"]
        with mock.patch.object(staging, "inspect", return_value=platform):
            receipt = staging.record(self.sha, 12, 2, cache)
        with mock.patch.object(staging, "load_receipt", return_value=receipt):
            self.assertEqual(staging.previous_cache(self.sha, platform), cache)
            self.assertEqual(staging.previous_cache(self.sha, self.digests["mcp-server-base"]), "")
            receipt["cache"] = "latest"
            self.assertEqual(staging.previous_cache(self.sha, platform), "")
            del receipt["cache"]
            self.assertEqual(staging.previous_cache(self.sha, platform), "")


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
        self.reuse(VERSION=f"queue-{self.current_sha}-12345")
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


if __name__ == "__main__":
    unittest.main()
