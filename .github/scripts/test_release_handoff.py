"""Non-publishing fixtures for selecting, relaying and loading scanned bytes."""

from copy import deepcopy
import datetime as dt
import fnmatch
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import tarfile
import unittest
from unittest.mock import patch
import zipfile
from test_release_oci import fixture_archive


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("handoff", ROOT / ".github/scripts/release-handoff.py")
HANDOFF = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(HANDOFF)
NOW = dt.datetime.now(dt.timezone.utc)
TIME = NOW.isoformat()
REPO = "example/project"
SOURCE, RELEASE, TREE = "a" * 40, "b" * 40, "c" * 40
MATRIX = {"include": [{"image": "sandbox-base"}]}


class HandoffFixture(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.run = {"id": 12, "run_attempt": 2, "head_sha": SOURCE, "path": HANDOFF.WORKFLOW,
                    "event": "merge_group", "head_branch": "gh-readonly-queue/release/1.4/pr-42-test",
                    "created_at": TIME, "status": "completed", "conclusion": "success",
                    "repository": {"full_name": REPO}, "head_repository": {"full_name": REPO}}
        self.index = {"schema": 1, "repository": REPO, "branch": "release/1.4", "source_sha": SOURCE,
                      "source_tree": TREE, "run_id": "12", "run_attempt": "2", "created_at": TIME, "records": []}
        self.artifacts = []
        self.archives = {}
        self.calls = []
        for i, arch in enumerate(("amd64", "arm64")):
            payload, oci = fixture_archive(arch)
            record = {key: self.index[key] for key in ("repository", "source_sha", "source_tree", "run_id", "run_attempt")}
            record.update(schema=1, created_at=TIME, image="sandbox-base", arch=arch, version="1.4.1",
                          previous_image="", image_id=oci["config"], oci=oci,
                          archive_digest="sha256:" + hashlib.sha256(payload).hexdigest())
            self.artifact(f"release-candidate-sandbox-base-{arch}-2", {"build.json": json.dumps(record), "image.oci.tar": payload})
            self.index["records"].append(record | {"scan_result": "success"})
        self.index_artifact()
        self.jobs = [{"name": "Release Image Security", "status": "completed", "conclusion": "success"},
                     *[{"name": f"Scan release candidate (sandbox-base, {arch})", "status": "completed", "conclusion": "success"}
                       for arch in ("amd64", "arm64")]]
        self.runs = [self.run]

    def artifact(self, name, files):
        artifact_id = len(self.archives) + 1
        archive = self.root / f"{artifact_id}.zip"
        with zipfile.ZipFile(archive, "w") as output:
            for file, data in files.items():
                output.writestr(file, data)
        value = {"id": artifact_id, "name": name, "expired": False, "created_at": TIME,
                 "digest": HANDOFF.digest(archive)}
        self.artifacts.append(value)
        self.archives[artifact_id] = archive
        return value

    def index_artifact(self):
        self.artifacts = [row for row in self.artifacts if not row["name"].startswith("release-candidate-index-")]
        return self.artifact("release-candidate-index-2", {"release-candidate-index.json": json.dumps(self.index)})

    def request(self, path):
        self.calls.append(path)
        if "/git/commits/" in path:
            return {"tree": {"sha": TREE}}
        if "/workflows/" in path:
            return {"workflow_runs": self.runs}
        if "/jobs?" in path:
            return {"jobs": self.jobs}
        if "/artifacts?" in path:
            return {"artifacts": self.artifacts}
        raise AssertionError(path)

    def fetch(self, repository, artifact, destination):
        self.assertEqual(repository, REPO)
        shutil.copyfile(self.archives[artifact["id"]], destination)
        if HANDOFF.digest(destination) != artifact["digest"]:
            raise ValueError("GitHub artifact archive checksum mismatch")

    def select(self):
        return HANDOFF.select(REPO, "release/1.4", RELEASE, "1.4.1", MATRIX, self.request, self.fetch, NOW)

    def test_synthetic_and_final_commits_with_the_same_tree_can_reuse_both_archives(self):
        selection = self.select()
        self.assertNotEqual(selection["release_sha"], selection["index"]["source_sha"])
        self.assertEqual(selection["release_tree"], selection["index"]["source_tree"])
        for arch in ("amd64", "arm64"):
            directory = self.root / arch
            HANDOFF.relay(selection, "sandbox-base", arch, directory, self.fetch)
            self.assertEqual(HANDOFF.digest(directory / "image.oci.tar"), HANDOFF.selected_record(selection, "sandbox-base", arch)["archive_digest"])
            self.assertFalse(directory.with_suffix(".zip").exists())

    def test_stored_archives_are_fetched_by_the_scanned_digest(self):
        # A scan keeps build.json in its artifact and the archive in the
        # candidate store, under the sha256 that build.json records.
        stored = {}
        for arch in ("amd64", "arm64"):
            name = f"release-candidate-sandbox-base-{arch}-2"
            old = next(row for row in self.artifacts if row["name"] == name)
            with zipfile.ZipFile(self.archives[old["id"]]) as files:
                build, payload = files.read("build.json"), files.read("image.oci.tar")
            self.artifacts.remove(old)
            self.artifact(name, {"build.json": build})
            stored[json.loads(build)["archive_digest"]] = payload
        selection = self.select()
        for arch in ("amd64", "arm64"):
            directory = self.root / f"stored-{arch}"
            HANDOFF.relay(selection, "sandbox-base", arch, directory, self.fetch,
                          lambda record, destination: destination.write_bytes(stored[record["archive_digest"]]))
            self.assertEqual(HANDOFF.digest(directory / "image.oci.tar"),
                             HANDOFF.selected_record(selection, "sandbox-base", arch)["archive_digest"])
        with self.assertRaisesRegex(ValueError, "bytes/metadata"):
            HANDOFF.relay(selection, "sandbox-base", "amd64", self.root / "swapped", self.fetch,
                          lambda record, destination: destination.write_bytes(b"other bytes"))

    def test_latest_failure_pending_or_cancelled_run_cannot_fall_back_to_older_green(self):
        for status, result in (("completed", "failure"), ("completed", "cancelled"), ("in_progress", None)):
            with self.subTest(status=status, result=result):
                self.runs = [self.run, self.run | {"id": 13, "status": status, "conclusion": result}]
                with self.assertRaisesRegex(ValueError, "Latest matching queue scan"):
                    self.select()

    def test_other_events_workflows_repositories_branches_and_expired_runs_are_rejected(self):
        for change in ({"event": "pull_request"}, {"event": "workflow_dispatch"}, {"path": "other.yml"},
                       {"head_branch": "gh-readonly-queue/main/pr-42"}, {"repository": {"full_name": "other/project"}},
                       {"head_repository": {"full_name": "other/project"}}, {"created_at": (NOW - dt.timedelta(days=2)).isoformat()}):
            with self.subTest(change=change):
                self.runs = [self.run | change]
                with self.assertRaisesRegex(ValueError, "No fresh scanned"):
                    self.select()

    def test_failed_skipped_missing_and_duplicate_scan_legs_or_gate_block_promotion(self):
        good = deepcopy(self.jobs)
        for result in ("failure", "skipped", "cancelled", "neutral", None):
            for i in (0, 1, 2):
                self.jobs = deepcopy(good)
                self.jobs[i]["conclusion"] = result
                with self.subTest(result=result, job=i), self.assertRaises(ValueError):
                    self.select()
        for jobs in (good[:-1], good + [good[0]], good + [good[1]]):
            self.jobs = jobs
            with self.assertRaises(ValueError):
                self.select()

    def test_index_revision_attempt_version_inventory_and_fixture_binding_fail_closed(self):
        good = deepcopy(self.index)
        for key, value in {"fixture": True, "source_sha": "d" * 40, "source_tree": "d" * 40,
                           "run_attempt": "1", "run_id": "11", "repository": "other/project",
                           "branch": "main", "created_at": (NOW + dt.timedelta(minutes=2)).isoformat()}.items():
            self.index = deepcopy(good) | {key: value}
            self.index_artifact()
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.select()
        for key, value in {"scan_result": "skipped", "arch": "ppc64le", "version": "1.4.0",
                           "source_sha": "e" * 40, "archive_digest": "mutable"}.items():
            self.index = deepcopy(good)
            self.index["records"][0][key] = value
            self.index_artifact()
            with self.subTest(record_key=key), self.assertRaises(ValueError):
                self.select()
        for records in ([], good["records"][:1], good["records"] + [good["records"][0]]):
            self.index = deepcopy(good) | {"records": records}
            self.index_artifact()
            with self.assertRaises(ValueError):
                self.select()

    def test_missing_expired_duplicate_or_unbound_archives_block_before_relay(self):
        good = deepcopy(self.artifacts)
        for artifacts in (good[1:], good + [good[0]], [good[0] | {"expired": True}, *good[1:]],
                          [good[0] | {"digest": ""}, *good[1:]]):
            self.artifacts = artifacts
            with self.assertRaises(ValueError):
                self.select()

    def test_archive_tampering_metadata_changes_extra_paths_and_symlinks_are_rejected(self):
        selection = self.select()
        row = HANDOFF.selected_record(selection, "sandbox-base", "amd64")
        archive = self.archives[row["artifact"]["id"]]
        archive.write_bytes(archive.read_bytes() + b"tampering")
        with self.assertRaisesRegex(ValueError, "checksum"):
            HANDOFF.relay(selection, "sandbox-base", "amd64", self.root / "bad", self.fetch)
        for names in ({"../build.json": "{}", "image.oci.tar": b"x"},
                      {"build.json": "{}", "image.oci.tar": b"x", "extra": "x"}):
            meta = self.artifact("test", names)
            with self.assertRaises(ValueError):
                HANDOFF.unpack(self.archives[meta["id"]], self.root / "bad", ["build.json", "image.oci.tar"])
        meta = self.artifact("test", {"build.json": "{}", "image.oci.tar": b"wrong bytes"})
        row["artifact"] = meta
        with self.assertRaisesRegex(ValueError, "bytes/metadata"):
            HANDOFF.relay(selection, "sandbox-base", "amd64", self.root / "wrong", self.fetch)

    def test_loaded_bytes_match_the_release_and_no_build_or_registry_command_runs_in_this_fixture(self):
        selection = self.select()
        directory = self.root / "loaded"
        HANDOFF.relay(selection, "sandbox-base", "arm64", directory, self.fetch)
        record = HANDOFF.selected_record(selection, "sandbox-base", "arm64")
        candidate = HANDOFF.load_module("release-candidate")
        original = HANDOFF.load_module
        def module(name):
            return candidate if name == "release-candidate" else original(name)
        with patch.dict(os.environ, {"GITHUB_REPOSITORY": REPO, "EXPECTED_VERSION": "1.4.1"}), patch.object(
            HANDOFF, "command", side_effect=[RELEASE, TREE]
        ), patch.object(HANDOFF, "load_module", side_effect=module), patch.object(
            candidate, "build_inputs", return_value={"version": "1.4.1", "previous_image": ""}
        ), patch.object(HANDOFF.subprocess, "run") as run:
            self.assertEqual(HANDOFF.verify_archive(selection, "sandbox-base", "arm64", directory), record)
            run.assert_not_called()
        (directory / "image.oci.tar").write_bytes(b"changed in same-run transfer")
        with patch.dict(os.environ, {"GITHUB_REPOSITORY": REPO, "EXPECTED_VERSION": "1.4.1"}), patch.object(
            HANDOFF, "command", side_effect=[RELEASE, TREE]
        ), patch.object(HANDOFF.subprocess, "run") as run, self.assertRaisesRegex(ValueError, "bytes changed"):
            HANDOFF.verify_archive(selection, "sandbox-base", "arm64", directory)
        run.assert_not_called()

    def test_preserved_oci_copy_binds_registry_runtime_and_all_provenance(self):
        record = self.index["records"][0]
        image = "docker.io/archestra/platform"
        directory = self.root / "promotion"
        directory.mkdir()
        (directory / "image.oci.tar").write_bytes(fixture_archive()[0])
        with tarfile.open(directory / "image.oci.tar") as archive:
            root_digest = json.load(archive.extractfile("index.json"))["manifests"][0]["digest"]
        def copy(args, **kwargs):
            self.assertEqual(args[:4], ["skopeo", "copy", "--all", "--preserve-digests"])
            # A transient registry error retries instead of failing the release run.
            self.assertEqual(args[args.index("--retry-times") + 1], "3")
            self.assertEqual(args[-1], "docker://" + image + "@" + root_digest)
            self.assertNotIn(":candidate-", " ".join(args))
            Path(args[args.index("--digestfile") + 1]).write_text(root_digest)
        values = [json.dumps({"manifests": [{"digest": record["oci"]["runtime_manifest"]},
                                           {"digest": record["oci"]["attestations"][0]}]}),
                  json.dumps({"config": {"digest": record["image_id"]}}), json.dumps({"layers": []})]
        with patch.dict(os.environ, {"GITHUB_RUN_ID": "14", "GITHUB_RUN_ATTEMPT": "1", "CANDIDATE_DIR": str(directory)}), patch.object(
            HANDOFF.subprocess, "run", side_effect=copy
        ) as run, patch.object(HANDOFF, "command", side_effect=values):
            self.assertEqual(HANDOFF.push(record, image, "amd64"), root_digest)
            run.assert_called_once()
        def changed_digest(args, **kwargs):
            Path(args[args.index("--digestfile") + 1]).write_text("sha256:" + "0" * 64)
        with patch.dict(os.environ, {"CANDIDATE_DIR": str(directory)}), patch.object(
            HANDOFF.subprocess, "run", side_effect=changed_digest
        ), patch.object(HANDOFF, "command") as inspect, self.assertRaisesRegex(ValueError, "scanned archive root"):
            HANDOFF.push(record, image, "amd64")
        inspect.assert_not_called()
        wrong = [values[0], json.dumps({"config": {"digest": "sha256:" + "0" * 64}})]
        with patch.dict(os.environ, {"GITHUB_RUN_ID": "14", "GITHUB_RUN_ATTEMPT": "1", "CANDIDATE_DIR": str(directory)}), patch.object(
            HANDOFF.subprocess, "run", side_effect=copy
        ), patch.object(HANDOFF, "command", side_effect=wrong), self.assertRaisesRegex(ValueError, "Registry image config"):
            HANDOFF.push(record, image, "amd64")
        with patch.dict(os.environ, {"GITHUB_RUN_ID": "14", "GITHUB_RUN_ATTEMPT": "1", "CANDIDATE_DIR": str(directory)}), patch.object(
            HANDOFF.subprocess, "run", side_effect=copy
        ), patch.object(HANDOFF, "command", return_value=json.dumps({"config": {"digest": record["image_id"]}})), self.assertRaisesRegex(ValueError, "provenance manifests"):
            HANDOFF.push(record, image, "amd64")

    def test_lookalike_registry_destinations_are_rejected_before_any_transfer(self):
        for image in ("dockerXio/archestra/platform", "docker.io.evil/archestra/platform",
                      "europe-west1-dockerXpkgXdev/friendly-path-465518-r6/archestra-public/platform",
                      # Release names belong to the release publisher; runs stage in ci/.
                      "ghcr.io/archestra-ai/mcp-server-base", "ghcr.io/archestra-ai/ci/nested/mcp-server-base"):
            with patch.object(HANDOFF.subprocess, "run") as run, self.assertRaisesRegex(ValueError, "destination"):
                HANDOFF.push(self.index["records"][0], image, "amd64")
            run.assert_not_called()


class WorkflowHandoffTests(unittest.TestCase):
    def test_fixture_dispatch_guards_every_production_step_and_confines_the_read_only_app_token(self):
        source = (ROOT / ".github/workflows/release-please.yml").read_text()
        job = re.split(r"^  [a-z][\w-]*:$", source.split("  release-please:\n", 1)[1], maxsplit=1, flags=re.M)[0]
        blocks = re.split(r"(?=^      - name: )", job, flags=re.M)[1:]
        # The relay legs run only for a release to publish, which a fixture
        # dispatch never resolves (its resolve step is skipped).
        relay = source.split("  relay-release-candidates:\n", 1)[1].split("    steps:\n", 1)[0]
        self.assertIn("    if: ${{ needs.release-please.outputs.platform_should_publish == 'true' }}\n", relay)
        self.assertIn("steps.resolve-release.outputs.should_publish", job.split("      platform_should_publish: ", 1)[1].splitlines()[0])
        exempt = {"Checkout repository", "Generate a token", "Verify non-publishing cross-run fixture with the existing App",
                  "Relay non-publishing fixture to a tokenless consumer"}
        for block in blocks:
            name = block.splitlines()[0].split("- name: ", 1)[1]
            if name not in exempt:
                condition = re.search(r"^        if: (.+)$", block, re.M)
                self.assertIsNotNone(condition, name)
                self.assertIn("!inputs.handoff-fixture", condition[1], name)
        token = next(block for block in blocks if block.startswith("      - name: Generate a token"))
        self.assertIn("permission-actions: read", token)
        self.assertIn("permission-contents: ${{ inputs.handoff-fixture && 'read' || 'write' }}", token)
        # Release PRs are written only by the shared Release Please workflow.
        for permission in ("permission-pull-requests", "permission-issues", "permission-workflows"):
            self.assertNotIn(permission, token)
        consumer = source.split("  verify-handoff-fixture:\n", 1)[1]
        self.assertNotIn("secrets.", consumer)
        self.assertNotIn("steps.generate-token", consumer)
        self.assertNotIn("actions:", consumer)

    def test_release_please_runs_only_through_the_shared_app_workflow_without_cloud_identity(self):
        source = (ROOT / ".github/workflows/release-please.yml").read_text()
        self.assertNotIn("googleapis/release-please-action", source)
        jobs = dict(re.findall(r"^  ([\w-]+):\n(.*?)(?=^  [\w-]+:\n|\Z)", source.split("\njobs:\n", 1)[1], re.M | re.S))
        shared = re.compile(r"^    uses: archestra-ai/\.github/\.github/workflows/release-please\.yml@[0-9a-f]{40} ", re.M)
        callers = {name: job for name, job in jobs.items() if shared.search(job)}
        self.assertEqual(set(callers), {"create-releases", "release-pr"})
        self.assertIn("skip-github-pull-request: true", callers["create-releases"])
        self.assertIn("skip-github-release: true", callers["release-pr"])
        for job in callers.values():
            # The called job's only permission: minting the release App token
            # through workload federation (the App trusts this caller file). Its
            # OIDC token names the shared file as job_workflow_ref, which no
            # Workload Identity trust accepts, so it gets no cloud identity.
            self.assertIn("    permissions:\n      id-token: write ", job)
            self.assertEqual(job.count("      id-token: write"), 1)
            self.assertNotIn("contents:", job)
            # No stored key: a client ID and the main/release/* environment gate.
            self.assertIn("      client-id: ${{ vars.ARCHESTRA_PLATFORM_RELEASER_GITHUB_APP_CLIENT_ID }}\n", job)
            self.assertIn("      environment: releaser\n", job)
            self.assertNotIn("secrets.", job)
            self.assertIn("target-branch: ${{ github.ref_name }}", job)
        self.assertIn("needs: [release-policy, release-please]", callers["release-pr"])

    def test_publishers_cannot_select_digest_or_image_artifacts_from_an_earlier_attempt(self):
        native = (ROOT / ".github/workflows/build-native-multi-arch-image.yml").read_text()
        release = (ROOT / ".github/workflows/release-please.yml").read_text()
        for source, prefix, current, stale in (
            (native, "${{ inputs.image_name }}-digests-", "platform-digests-0-2", "platform-digests-0-1"),
            (release, "release-image-", "release-image-platform-2", "release-image-platform-1"),
        ):
            pattern = next(line.split("pattern: ", 1)[1] for line in source.splitlines() if "pattern: " + prefix in line)
            pattern = pattern.replace("${{ inputs.image_name }}", "platform").replace("${{ github.run_attempt }}", "2")
            self.assertTrue(fnmatch.fnmatchcase(current, pattern))
            self.assertFalse(fnmatch.fnmatchcase(stale, pattern))

    def test_relay_inventory_matches_publishers_and_release_build_has_no_rebuild_fallback(self):
        policy = HANDOFF.load_module("release-image-policy")
        expected = {row["image"] for row in policy.candidate_matrix(ROOT)["include"]}
        release = (ROOT / ".github/workflows/release-please.yml").read_text()
        relay = release.split("  relay-release-candidates:\n", 1)[1].split("\n  release-pr:\n", 1)[0]
        matrix = relay.split("        image:\n", 1)[1].split("    steps:\n", 1)[0]
        images = re.findall(r"^          - ([a-z0-9-]+)$", matrix, re.M)
        self.assertEqual(set(images), expected)
        self.assertEqual(len(images), len(set(images)))
        # Each leg relays its matrix image from the selection release-please
        # validated, and every image build waits for all the legs.
        self.assertIn("image_name: ${{ matrix.image }}", relay)
        self.assertIn("name: release-candidate-selection-${{ github.run_attempt }}", relay)
        for job in re.findall(r"^  (build-and-push-[\w-]+):$", release, re.M):
            section = re.split(r"^  [a-z][\w-]*:$", release.split(f"  {job}:\n", 1)[1], maxsplit=1, flags=re.M)[0]
            self.assertIn("      - relay-release-candidates\n", section, job)
        native = (ROOT / ".github/workflows/build-native-multi-arch-image.yml").read_text()
        build = native.split("      - name: Build Docker image\n", 1)[1].split("      - name:", 1)[0]
        self.assertIn("!startsWith(inputs.checkout_ref, 'platform-v')", build)
        self.assertLess(native.index("Promote exact scanned bytes without rebuilding"), native.index("Export digest"))
        self.assertLess(native.index("Promote exact scanned bytes without rebuilding"), native.index("Scan release bytes before tagging"))
        self.assertLess(native.index("Scan release bytes before tagging"), native.index("Create manifest list and push"))
        relay_action = (ROOT / ".github/actions/relay-release-candidate/action.yml").read_text()
        self.assertEqual(relay_action.count("GH_TOKEN: ${{ inputs.token }}"), 2)
        self.assertEqual(relay_action.count("CANDIDATE_STORE_TOKEN: ${{ inputs.store_token }}"), 2)
        # Credentials stay in the original release job; native publishers use
        # only same-run artifact downloads, with no new App secrets or scopes.
        self.assertNotIn("ARCHESTRA_RELEASER_GITHUB_APP", native)
        self.assertNotIn("APP_PRIVATE_KEY", native)
        self.assertNotIn("actions: read", native)


class RegistryResponse(io.BytesIO):
    def __init__(self, body, headers=None):
        super().__init__(body)
        self.headers = headers or {}


class PushIndexTests(unittest.TestCase):
    """The release pushes the queue's signed multi-arch index, byte for byte."""

    def selection(self):
        proofs = {arch: fixture_archive(arch)[1] for arch in ("amd64", "arm64")}
        data = HANDOFF.load_module("release-oci").multi_arch_index(proofs)
        digest = "sha256:" + hashlib.sha256(data).hexdigest()
        records = [{"image": "platform", "arch": arch, "oci": proof} for arch, proof in proofs.items()]
        return {"index": {"records": records, "release_indexes": {"platform": {"digest": digest}}}}, data, digest

    def push(self, selection, stored=None):
        requests = []
        def opener(request, timeout):
            requests.append(request)
            if request.full_url.startswith("https://ghcr.io/token?"):
                return RegistryResponse(b'{"token": "bearer"}')
            return RegistryResponse(b"", {"Docker-Content-Digest": stored})
        result = HANDOFF.push_index(selection, "platform", "ghcr.io/archestra-ai/ci/platform", "1.5.0-rc.40",
                                    "github-token", "archestra-platform-releaser[bot]", opener=opener)
        return result, requests

    def test_pushes_the_index_the_queue_signed(self):
        selection, data, digest = self.selection()
        result, requests = self.push(selection, stored=digest)
        self.assertEqual(result, digest)
        grant, upload = requests
        self.assertIn("scope=repository%3Aarchestra-ai%2Fci%2Fplatform%3Apull%2Cpush", grant.full_url)
        self.assertEqual(upload.get_method(), "PUT")
        self.assertEqual(upload.full_url, "https://ghcr.io/v2/archestra-ai/ci/platform/manifests/1.5.0-rc.40")
        self.assertEqual(upload.data, data)
        self.assertEqual(upload.get_header("Content-type"), "application/vnd.oci.image.index.v1+json")
        self.assertEqual(upload.get_header("Authorization"), "Bearer bearer")

    def test_an_index_the_queue_did_not_sign_pushes_nothing(self):
        selection, _, digest = self.selection()
        for signed in (None, "sha256:" + "0" * 64):
            changed = deepcopy(selection)
            changed["index"]["release_indexes"] = {} if signed is None else {"platform": {"digest": signed}}
            with self.subTest(signed=signed), self.assertRaisesRegex(ValueError, "signed no release index"):
                self.push(changed, stored=digest)

    def test_a_registry_that_stores_other_bytes_fails(self):
        selection, _, _ = self.selection()
        with self.assertRaisesRegex(ValueError, "The registry stored"):
            self.push(selection, stored="sha256:" + "0" * 64)

    def test_only_staging_names_are_written(self):
        selection, _, digest = self.selection()
        with self.assertRaisesRegex(ValueError, "Unexpected release index destination"):
            HANDOFF.push_index(selection, "platform", "docker.io/archestra/platform", "1.5.0", "t", "a",
                               opener=lambda *args, **kwargs: self.fail("no request"))


class GhRetryTests(unittest.TestCase):
    def attempts(self, *results):
        calls = []

        def run(args, stdout, stderr, text):
            code, out, err = results[len(calls)]
            calls.append(args)
            if stdout is subprocess.PIPE:
                return subprocess.CompletedProcess(args, code, out, err)
            stdout.write(out)
            return subprocess.CompletedProcess(args, code, None, err)
        return calls, run

    def test_transient_github_errors_are_retried_and_a_download_keeps_only_the_final_bytes(self):
        calls, run = self.attempts((1, b"partial", "gh: HTTP 503"), (1, b"", "gh: HTTP 429"), (0, b"bytes", ""))
        with tempfile.TemporaryDirectory() as temp, patch.object(HANDOFF.subprocess, "run", side_effect=run), \
                patch.object(HANDOFF.time, "sleep") as sleep:
            archive = Path(temp) / "a.zip"
            artifact = {"id": 7, "digest": "sha256:" + hashlib.sha256(b"bytes").hexdigest()}
            HANDOFF.download(REPO, artifact, archive)
            self.assertEqual(archive.read_bytes(), b"bytes")
        self.assertEqual(len(calls), 3)
        self.assertEqual([c.args[0] for c in sleep.call_args_list], [5, 15])

    def test_real_errors_fail_without_retry_and_persistent_5xx_gives_up(self):
        calls, run = self.attempts((1, "", "gh: Not Found (HTTP 404)"))
        with patch.object(HANDOFF.subprocess, "run", side_effect=run), patch.object(HANDOFF.time, "sleep") as sleep, \
                self.assertRaises(subprocess.CalledProcessError):
            HANDOFF.api("repos/x/y")
        self.assertEqual((len(calls), sleep.call_count), (1, 0))
        calls, run = self.attempts(*[(1, "", "gh: HTTP 502")] * HANDOFF.GH_ATTEMPTS)
        with patch.object(HANDOFF.subprocess, "run", side_effect=run), patch.object(HANDOFF.time, "sleep"), \
                self.assertRaises(subprocess.CalledProcessError):
            HANDOFF.api("repos/x/y")
        self.assertEqual(len(calls), HANDOFF.GH_ATTEMPTS)


class RegistryReadTests(unittest.TestCase):
    REFERENCE = "ghcr.io/archestra-ai/ci/platform@sha256:" + "1" * 64

    def failure(self, text):
        return subprocess.CalledProcessError(1, ["docker"], stderr=text)

    def test_a_just_pushed_reference_the_registry_does_not_serve_yet_is_read_again(self):
        unsettled = [self.failure(f"ERROR: {self.REFERENCE}: not found"),
                     self.failure("unexpected status: MANIFEST_UNKNOWN: manifest unknown"), "{}"]
        with patch.object(HANDOFF, "command", side_effect=unsettled) as command, \
                patch.object(HANDOFF.time, "sleep") as sleep:
            self.assertEqual(HANDOFF.inspect(self.REFERENCE), "{}")
        self.assertEqual(command.call_args.args[-2:], (self.REFERENCE, "--raw"))
        self.assertEqual([c.args[0] for c in sleep.call_args_list], [5, 10])

    def test_other_registry_errors_fail_at_once_and_a_reference_that_never_appears_gives_up(self):
        with patch.object(HANDOFF, "command", side_effect=self.failure("denied: permission_denied")) as command, \
                patch.object(HANDOFF.time, "sleep") as sleep, self.assertRaises(subprocess.CalledProcessError):
            HANDOFF.inspect(self.REFERENCE)
        self.assertEqual((command.call_count, sleep.call_count), (1, 0))
        with patch.object(HANDOFF, "command", side_effect=self.failure("not found")) as command, \
                patch.object(HANDOFF.time, "sleep"), self.assertRaises(subprocess.CalledProcessError):
            HANDOFF.inspect(self.REFERENCE)
        self.assertEqual(command.call_count, HANDOFF.REGISTRY_ATTEMPTS)

    def test_the_index_push_hands_over_only_once_the_tag_serves_the_pushed_index(self):
        digest = "sha256:" + "2" * 64
        with tempfile.TemporaryDirectory() as temp:
            selection, output = Path(temp) / "selection.json", Path(temp) / "output"
            selection.write_text("{}")
            env = {"SELECTION_FILE": str(selection), "IMAGE_NAME": "platform", "VERSION": "1.5.13", "GH_TOKEN": "t",
                   "IMAGE_DESTINATION": "ghcr.io/archestra-ai/ci/platform", "GITHUB_ACTOR": "a",
                   "GITHUB_OUTPUT": str(output)}
            served = [self.failure("ERROR: ghcr.io/archestra-ai/ci/platform:1.5.13: not found"),
                      json.dumps({"digest": digest})]
            with patch.dict(os.environ, env), patch.object(HANDOFF.sys, "argv", ["release-handoff.py", "push-index"]), \
                    patch.object(HANDOFF, "push_index", return_value=digest), patch.object(HANDOFF.time, "sleep"), \
                    patch.object(HANDOFF, "command", side_effect=served) as command:
                HANDOFF.main()
            self.assertEqual(command.call_args.args[4], "ghcr.io/archestra-ai/ci/platform:1.5.13")
            self.assertEqual(output.read_text(), f"digest={digest}\n")
            with patch.dict(os.environ, env), patch.object(HANDOFF.sys, "argv", ["release-handoff.py", "push-index"]), \
                    patch.object(HANDOFF, "push_index", return_value=digest), \
                    patch.object(HANDOFF, "command", return_value=json.dumps({"digest": "sha256:" + "3" * 64})), \
                    self.assertRaisesRegex(ValueError, "does not serve"):
                HANDOFF.main()
            self.assertEqual(output.read_text(), f"digest={digest}\n")


if __name__ == "__main__":
    unittest.main()
