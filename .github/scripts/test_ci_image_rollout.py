import contextlib
import datetime as dt
import hashlib
import importlib.util
import io
import json
import os
import subprocess
import tarfile
import tempfile
import textwrap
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
    def test_daily_benchmark_uses_a_verified_image_that_staging_publishes(self):
        workflow = (SCRIPTS.parent / "workflows/benchmark.yml").read_text()
        step = workflow.split("      - name: Resolve staging deployment facts\n", 1)[1]
        shell = textwrap.dedent(step.split("        run: |\n", 1)[1].split("\n      - name:", 1)[0])
        sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=SCRIPTS, text=True).strip()
        self.assertIn("platform-slim", staging.inventory(sha))
        digest = "sha256:" + "b" * 64
        tag = f"{staging.SLIM}:{sha}"
        ref = "refs/heads/main"
        cert = dict(buildTrigger="push", sourceRepositoryRef=ref,
                    buildConfigURI=f"https://github.com/{staging.REPOSITORY}/.github/workflows/on-commits-to-main.yml@{ref}")
        subject = {"name": staging.SLIM, "digest": {"sha256": digest[7:]}}
        proof = json.dumps([{"verificationResult": {"statement": {"subject": [subject]},
                                                   "signature": {"certificate": cert}}}])
        with tempfile.TemporaryDirectory() as tmp:
            for command, body in {
                "kubectl": '''case "$*" in
                    *containers*image*) echo "$DEPLOYED" ;;
                    *serviceAccountName*) echo platform ;;
                    *) echo sandbox ;;
                esac''',
                "docker": '''[ "$4" = "$TAG" ] && echo "$MANIFEST"''',
                "gh": '''[ "$3" = "oci://$PINNED" ] && echo "$PROOF"''',
            }.items():
                tool = Path(tmp, command)
                tool.write_text("#!/bin/sh\n" + body + "\n")
                tool.chmod(0o755)
            output = Path(tmp, "outputs")
            pinned = f"{staging.SLIM}@{digest}"
            for deployed, evidence, valid in [
                (tag, proof, True), (tag.replace("ghcr.io/", "us-docker.pkg.dev/project/ghcr/"), proof, True),
                (tag, "[]", False), (tag.replace("platform-slim", "platform"), proof, False),
                (tag.replace("ghcr.io", "other.example"), proof, False), (tag.replace(sha, "latest"), proof, False),
            ]:
                with self.subTest(deployed=deployed, valid=valid):
                    output.write_text("")
                    run = subprocess.run(["bash", "-c", shell], cwd=SCRIPTS.parents[1], capture_output=True, text=True,
                                         env=os.environ | {"PATH": tmp + os.pathsep + os.environ["PATH"],
                                             "GITHUB_OUTPUT": str(output), "GITHUB_REPOSITORY": staging.REPOSITORY,
                                             "GITHUB_EVENT_NAME": "schedule", "GITHUB_SHA": sha, "DEPLOYED": deployed,
                                             "TAG": tag, "MANIFEST": json.dumps({"digest": digest}),
                                             "PINNED": pinned, "PROOF": evidence})
                    self.assertEqual(run.returncode == 0, valid, run.stderr)
                    self.assertEqual(output.read_text(), f"platform_image={pinned}\nplatform_sa=platform\nsandbox_image=sandbox\n"
                                     if valid else "")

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

        with mock.patch.object(staging, "verify_image") as verify, mock.patch.object(staging.handoff, "command", side_effect=read):
            self.assertEqual(staging.previous_assets(sha, index), f"previous-assets-digest={assets}")
            verify.assert_called_once_with(staging.SLIM, index, sha)
            with mock.patch.dict(layer, digest="latest"), self.assertRaises(ValueError):
                staging.previous_assets(sha, index)
            with mock.patch.dict(layer, size=32):
                self.assertEqual(staging.previous_assets(sha, index), "")
            verify.side_effect = ValueError("unverified")
            with self.assertRaisesRegex(ValueError, "unverified"):
                staging.previous_assets(sha, index)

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
        self.runs = [self.run]
        self.artifact = dict(name="staging-images-2", id=44, expired=False, size_in_bytes=1000,
                             created_at=dt.datetime.now(dt.timezone.utc).isoformat(), digest="sha256:" + "b" * 64)
        self.artifacts = [self.artifact]
        inventory = mock.patch.object(staging, "inventory", return_value=list(self.digests))
        inventory.start()
        self.addCleanup(inventory.stop)
        ref = "refs/heads/" + self.run["head_branch"]
        self.cert = dict(buildTrigger="merge_group", sourceRepositoryRef=ref,
                         buildConfigURI=f"https://github.com/{staging.REPOSITORY}/{self.run['path']}@{ref}",
                         runInvocationURI=f"https://github.com/{staging.REPOSITORY}/actions/runs/12/attempts/2")
        gh = mock.patch.object(staging.handoff, "gh", side_effect=self.verify)
        self.gh = gh.start()
        self.addCleanup(gh.stop)

    def verify(self, args):
        self.assertEqual(args[:2], ["attestation", "verify"])
        self.assertIn("--deny-self-hosted-runners", args)
        for flag, expected in [("--repo", staging.REPOSITORY), ("--source-digest", self.sha),
                               ("--signer-workflow", staging.SIGNER), ("--signer-digest", self.sha)]:
            self.assertEqual(args[args.index(flag) + 1], expected)
        image, digest = args[2].removeprefix("oci://").split("@")
        subject = {"name": image, "digest": {"sha256": digest.removeprefix("sha256:")}}
        return json.dumps([{"verificationResult": {"statement": {"subject": [subject]},
                                                   "signature": {"certificate": self.cert}}}])

    def test_missing_or_wrong_provenance_stops_all_writes(self):
        for changes in ({"buildTrigger": "pull_request"}, {"sourceRepositoryRef": "refs/heads/main"},
                        {"buildConfigURI": "another workflow"}, {"runInvocationURI": "another attempt"}):
            with self.subTest(changes=changes), mock.patch.dict(self.cert, changes), mock.patch.object(subprocess, "run") as docker:
                with self.assertRaisesRegex(ValueError, "provenance"):
                    staging.promote(self.sha, self.select())
                docker.assert_not_called()
        for response in ("[]", self.verify_wrong_subject, subprocess.CalledProcessError(1, "gh")):
            def verify_one(args):
                if "platform-slim@" not in args[2]:
                    return self.verify(args)
                if isinstance(response, Exception):
                    raise response
                return response(args) if callable(response) else response
            self.gh.side_effect = verify_one
            with mock.patch.object(subprocess, "run") as docker:
                with self.assertRaises((ValueError, subprocess.CalledProcessError)):
                    staging.promote(self.sha, self.select())
                docker.assert_not_called()

    def verify_wrong_subject(self, args):
        return self.verify(args).replace("platform-slim", "mcp-server-base")

    def select(self, operation=staging.select):
        def request(path):
            if "/workflows/" in path:
                self.assertIn(f"event=merge_group&head_sha={self.sha}", path)
                return {"workflow_runs": self.runs}
            if "/jobs?" in path:
                self.assertIn("/runs/12/attempts/2/jobs?", path)
                return {"jobs": [self.gate]}
            self.assertIn("/runs/12/artifacts?per_page=", path)
            return {"artifacts": self.artifacts}

        def fetch(repository, artifact, destination):
            with zipfile.ZipFile(destination, "w") as archive:
                archive.writestr(staging.FILENAME, json.dumps(self.receipt))
        return operation(self.sha, request=request, fetch=fetch)

    def test_publish_rebuilds_only_on_confirmed_absence(self):
        with mock.patch.object(staging, "promote") as promote:
            self.assertEqual(self.select(staging.publish), "promoted")
            promote.assert_called_once_with(self.sha, self.digests)
            promote.reset_mock()
            self.artifacts = [{"name": "unrelated-report"}]
            self.assertEqual(self.select(staging.publish), "missing")
            self.gate["conclusion"] = "failure"
            with self.assertRaisesRegex(ValueError, "gate"):
                self.select(staging.publish)
            self.runs = []
            self.assertEqual(self.select(staging.publish), "missing")
            with self.assertRaises(subprocess.CalledProcessError):
                staging.publish(self.sha, request=mock.Mock(side_effect=subprocess.CalledProcessError(1, "gh")))
            promote.assert_not_called()

    def test_malformed_github_listings_do_not_trigger_recovery(self):
        for field in ("runs", "artifacts"):
            for malformed in ("", {}, None):
                with self.subTest(field=field, value=malformed), mock.patch.object(self, field, malformed), \
                        self.assertRaisesRegex(ValueError, "Invalid GitHub listing"):
                    self.select(staging.publish)

    def test_verification_and_publication_errors_never_request_a_rebuild(self):
        with mock.patch.object(staging, "promote", side_effect=ValueError("registry mismatch")):
            with self.assertRaisesRegex(ValueError, "registry mismatch"):
                self.select(staging.publish)
        with mock.patch.object(staging, "promote") as promote:
            with mock.patch.object(staging.handoff, "unpack", side_effect=ValueError("bad archive")):
                with self.assertRaisesRegex(ValueError, "bad archive"):
                    self.select(staging.publish)
            self.gh.side_effect = subprocess.CalledProcessError(1, "gh")
            with self.assertRaises(subprocess.CalledProcessError):
                self.select(staging.publish)
            promote.assert_not_called()

    def test_main_outputs_an_explicit_publication_decision_only_on_success(self):
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / "outputs"
            with mock.patch.dict(os.environ, GITHUB_SHA=self.sha, GITHUB_REPOSITORY=staging.REPOSITORY,
                                 GITHUB_REF="refs/heads/main", GITHUB_EVENT_NAME="push", GITHUB_OUTPUT=str(output)), \
                    mock.patch.object(staging, "load_receipt", side_effect=[
                        self.receipt, staging.MissingReceipt(), ValueError("wrong attempt")]), \
                    mock.patch.object(staging, "promote") as promote:
                staging.main("promote")
                staging.main("promote")
                with self.assertRaisesRegex(ValueError, "wrong attempt"):
                    staging.main("promote")
                self.assertEqual(output.read_text().splitlines(), ["publication=promoted", "publication=missing"])
                promote.assert_called_once_with(self.sha, self.digests)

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
            with self.subTest(changes=changes), mock.patch.dict(item, changes), \
                    mock.patch.object(staging, "promote"), self.assertRaises(ValueError):
                self.select(staging.publish)

    def test_queued_digests_are_promoted_without_rebuilding_or_reading_mutable_tags(self):
        def inspect(ref):
            name, tag = ref.rsplit("/", 1)[1].split(":")
            self.assertIn(tag, (f"queue-{self.sha}-12-2", self.sha))
            return self.digests[name]
        with mock.patch.object(staging, "inspect", side_effect=inspect), mock.patch.object(subprocess, "run") as docker:
            self.assertEqual(staging.record(self.sha, 12, 2), self.receipt)
            staging.promote(self.sha, self.select())
        for name, digest in self.digests.items():
            image = f"{staging.REGISTRY}/{name}"
            self.assertIn(f"oci://{image}@{digest}", [call.args[0][2] for call in self.gh.call_args_list])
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

    def test_cache_falls_back_to_the_newest_queue_build_among_recent_main_commits(self):
        cache = "sha256:" + "e" * 64
        direct, failed, reused, queued, older = (c * 40 for c in "12345")
        receipts = {failed: ValueError("No successful staging gate"), reused: {"images": {}},
                    queued: {"cache": cache}, older: {"cache": "sha256:" + "f" * 64}}

        def load(sha, request, fetch):
            outcome = receipts.get(sha, staging.MissingReceipt(sha))
            if isinstance(outcome, Exception):
                raise outcome
            return outcome
        listing = [{"sha": sha} for sha in (direct, failed, reused, queued, older)]
        with mock.patch.object(staging, "load_receipt", side_effect=load):
            self.assertEqual(staging.recent_cache(direct, lambda path: listing), cache)
            self.assertEqual(staging.recent_cache(direct, lambda path: listing[:3]), "")
            self.assertEqual(staging.recent_cache(direct, lambda path: [{"sha": "main"}, *listing]), "")
            self.assertEqual(staging.recent_cache("main", lambda path: listing), "")

    def test_queue_builds_and_rebuilds_on_main_resolve_a_cache(self):
        cache = "sha256:" + "e" * 64
        for event, expected in (("merge_group", cache), ("push", cache), ("workflow_dispatch", None)):
            output = io.StringIO()
            with self.subTest(event=event), mock.patch.dict(os.environ, {
                "GITHUB_SHA": self.sha, "GITHUB_REPOSITORY": staging.REPOSITORY, "GITHUB_EVENT_NAME": event,
                "PREVIOUS_SHA": "b" * 40, "PREVIOUS_DIGEST": "sha256:" + "c" * 64,
            }), mock.patch.object(staging, "previous_assets", return_value="previous-assets-digest="), \
                    mock.patch.object(staging, "previous_cache", return_value=""), \
                    mock.patch.object(staging, "recent_cache", return_value=cache), \
                    contextlib.redirect_stdout(output):
                staging.main("previous-assets")
                self.assertEqual(f"cache-digest={expected}" in output.getvalue(), expected is not None)
                self.assertEqual("cache-digest" in output.getvalue(), expected is not None)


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
            "if sys.argv[1:3] == ['attestation', 'verify']:\n"
            "    if os.getenv('FAKE_UNSIGNED'): sys.exit(1)\n"
            "    assert sys.argv[sys.argv.index('--source-digest')+1] == os.environ['PREVIOUS_SHA']\n"
            "    assert sys.argv[3] == 'oci://' + os.environ['IMAGE'] + '@' + os.environ['SOURCE_DIGEST']\n"
            "    cert = dict(buildTrigger='push', sourceRepositoryRef='refs/heads/main', "
            "buildConfigURI='https://github.com/archestra-ai/archestra/.github/workflows/on-commits-to-main.yml@refs/heads/main')\n"
            "    subject = dict(name=os.environ['IMAGE'], digest=dict(sha256='1'.zfill(64)))\n"
            "    print(json.dumps([dict(verificationResult=dict(statement=dict(subject=[subject]), signature=dict(certificate=cert)))]))\n"
            "    sys.exit(0)\n"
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
            "GITHUB_EVENT_NAME": "push",
            "GITHUB_REPOSITORY": staging.REPOSITORY,
            "GITHUB_SHA": self.current_sha,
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
        self.reuse(GITHUB_EVENT_NAME="merge_group", VERSION=f"queue-{self.current_sha}-12345-1")
        self.assertTrue(self.marker.exists())
        self.assertEqual(self.output.read_text(), f"reused=true\ndigest=sha256:{1:064d}\n")

    def test_queue_rebuilds_instead_of_reusing_unsigned_images(self):
        self.reuse(GITHUB_EVENT_NAME="merge_group", FAKE_UNSIGNED="1")
        self.assertFalse(self.marker.exists())
        self.assertFalse(self.output.exists())

    def test_release_tag_reuses_the_same_source_commit(self):
        self.reuse(VERSION="1.4.0-rc.7")
        self.assertEqual(self.output.read_text(), f"reused=true\ndigest=sha256:{1:064d}\n")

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
        self.assertEqual(self.output.read_text(), f"reused=true\ndigest=sha256:{1:064d}\n")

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
        self.assertEqual(self.output.read_text(), f"reused=true\ndigest=sha256:{1:064d}\n")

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
