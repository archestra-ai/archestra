"""Run the release steps of build-desktop.yml with a fake `gh`, and check the workflow's policy."""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = (ROOT / ".github/workflows/build-desktop.yml").read_text()
SPEC = importlib.util.spec_from_file_location(
    "desktop_release_lock", Path(__file__).with_name("desktop-release-lock.py"),
)
writer = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(writer)

JOBS = dict(re.findall(r"^  ([a-z-]+):\n((?:    .*\n|\n|  #.*\n)+)", WORKFLOW.split("\njobs:\n", 1)[1], re.M))
CHECK = importlib.util.spec_from_file_location(
    "desktop_version", Path(__file__).with_name("desktop-version.py"),
)
check = importlib.util.module_from_spec(CHECK)
CHECK.loader.exec_module(check)
MAIN_VERSION = check.package_version((ROOT / check.MANIFEST).read_text())
VERSION = "9.8.7"
TAG = "archestra-desktop-v9.8.7"
SHA = "c" * 40


def run_script(job, name):
    """The `run: |` script of a named step."""
    step = JOBS[job].split(f"      - name: {name}\n", 1)[1]
    lines = step.split("        run: |\n", 1)[1].splitlines()
    script = []
    for line in lines:
        if line.strip() and not line.startswith(" " * 10):
            break
        script.append(line[10:])
    return "\n".join(script)


def content(name):
    return f"binary of {name}\n".encode()


def write_fakes(directory, fakes):
    """Bash scripts that stand in for commands when `directory` comes first on PATH."""
    for name, body in fakes.items():
        fake = Path(directory) / name
        fake.write_text("#!/bin/bash\n" + body)
        fake.chmod(0o755)


SIGNING_JOBS = [job for job in JOBS if job.startswith("sign-")]
MACOS_FILES = tuple(name for name in writer.FILES if "darwin" in name)
# Every file of a release: the six binaries and the two macOS apps.
RELEASE_FILES = writer.FILES + writer.APP_FILES


class ReleaseStepTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.work = root / "work"
        self.runner = root / "runner"
        self.binaries = root / "bin"
        self.calls = root / "gh-calls"
        self.output = root / "github-output"
        for directory in (self.work, self.runner, self.binaries):
            directory.mkdir()
        (self.work / ".github").symlink_to(ROOT / ".github")
        # Answers `gh api` per path, lists the drafts it is told about, and
        # records every call. An upload also records the files it was given.
        write_fakes(self.binaries, {"gh": (
            'printf "%s\\n" "$*" >> "$ARCHESTRA_TEST_GH_CALLS"\n'
            'case "$1 $2" in\n'
            '  "api repos/archestra-ai/archestra/releases/tags/"*) answer="$ARCHESTRA_TEST_RELEASE" ;;\n'
            '  "api repos/archestra-ai/archestra/git/ref/tags/"*) answer="$ARCHESTRA_TEST_TAG" ;;\n'
            '  "release list") printf "%s" "$ARCHESTRA_TEST_DRAFTS"; exit 0 ;;\n'
            '  "release upload")\n'
            "    shift 3\n"
            '    for file in "$@"; do\n'
            '      if [ -f "$file" ]; then cp "$file" "$ARCHESTRA_TEST_UPLOADS/"; fi\n'
            "    done\n"
            "    exit 0 ;;\n"
            '  "release create") exit "$ARCHESTRA_TEST_CREATE_STATUS" ;;\n'
            '  "release "*) exit 0 ;;\n'
            "  *) answer=unexpected ;;\n"
            "esac\n"
            'case "$answer" in\n'
            "  found) exit 0 ;;\n"
            '  missing) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;\n'
            '  *) echo "gh: Server Error (HTTP 502)" >&2; exit 1 ;;\n'
            "esac\n"
        )})
        self.uploads = root / "uploads"
        self.uploads.mkdir()

    def run_step(self, job, name, cwd, **env):
        self.calls.unlink(missing_ok=True)
        self.output.unlink(missing_ok=True)
        result = subprocess.run(
            ["bash", "-c", run_script(job, name)], cwd=cwd, capture_output=True, text=True,
            env=os.environ | {
                "PATH": f"{self.binaries}:{os.environ['PATH']}",
                "GITHUB_REPOSITORY": "archestra-ai/archestra", "GITHUB_SHA": SHA,
                "GITHUB_OUTPUT": str(self.output), "RUNNER_TEMP": str(self.runner),
                "ARCHESTRA_TEST_GH_CALLS": str(self.calls), "ARCHESTRA_TEST_UPLOADS": str(self.uploads),
                "ARCHESTRA_TEST_RELEASE": "missing", "ARCHESTRA_TEST_TAG": "missing",
                "ARCHESTRA_TEST_DRAFTS": "", "ARCHESTRA_TEST_CREATE_STATUS": "0",
                "VERSION": VERSION, "TAG": TAG,
            } | env,
        )
        calls = self.calls.read_text().splitlines() if self.calls.exists() else []
        outputs = dict(
            line.split("=", 1) for line in (self.output.read_text().splitlines() if self.output.exists() else [])
        )
        return result, calls, outputs

    def release_state(self, **env):
        return self.run_step("release-state", "Read the version and whether it is published", ROOT, **env)

    def publish(self, **env):
        return self.run_step("publish", "Create and publish release", self.work, **env)

    def build_outputs(self, names=None):
        dist = self.work / "dist"
        dist.mkdir(exist_ok=True)
        for name in RELEASE_FILES if names is None else names:
            (dist / name).write_bytes(content(name))

    def test_unpublished_version_is_to_be_published(self):
        result, calls, outputs = self.release_state()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(outputs, {
            "version": MAIN_VERSION, "tag": f"archestra-desktop-v{MAIN_VERSION}", "published": "false",
        })
        self.assertEqual(len(calls), 2)

    def test_published_version_is_skipped(self):
        result, calls, outputs = self.release_state(ARCHESTRA_TEST_RELEASE="found")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(outputs["published"], "true")
        self.assertEqual(len(calls), 1)

    def test_a_tag_without_a_release_and_a_failed_request_stop_the_job(self):
        for release, tag, expected in (
            ("missing", "found", "exists without a published release"),
            ("broken", "missing", "HTTP 502"),
            ("missing", "broken", "HTTP 502"),
        ):
            with self.subTest(release=release, tag=tag):
                result, _, outputs = self.release_state(ARCHESTRA_TEST_RELEASE=release, ARCHESTRA_TEST_TAG=tag)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("::error::", result.stdout)
                self.assertIn(expected, result.stdout)
                self.assertNotIn("published", outputs)

    def test_release_is_a_draft_until_its_nine_files_are_uploaded(self):
        self.build_outputs()
        result, calls, _ = self.publish()
        self.assertEqual(result.returncode, 0, result.stderr)
        notes = self.runner / "notes.md"
        self.assertEqual(calls, [
            "release list --repo archestra-ai/archestra --json tagName,isDraft "
            f'--jq .[] | select(.isDraft and .tagName == "{TAG}") | .tagName',
            f"release create {TAG} --repo archestra-ai/archestra --target {SHA} "
            f"--title desktop: v{VERSION} --notes-file {notes} --draft",
            f"release upload {TAG} " + " ".join(f"dist/{name}" for name in RELEASE_FILES)
            + " dist/SHA256SUMS --repo archestra-ai/archestra",
            f"release edit {TAG} --repo archestra-ai/archestra --draft=false --latest=false",
        ])
        sums = "".join(f"{hashlib.sha256(content(name)).hexdigest()}  {name}\n" for name in RELEASE_FILES)
        self.assertEqual(sorted(entry.name for entry in self.uploads.iterdir()), sorted([*RELEASE_FILES, "SHA256SUMS"]))
        self.assertEqual((self.uploads / "SHA256SUMS").read_text(), sums)
        self.assertEqual(writer.parse_sums(sums), {name: hashlib.sha256(content(name)).hexdigest() for name in RELEASE_FILES})
        text = notes.read_text()
        self.assertIn(f"`archestra` v{VERSION}", text)
        self.assertIn(SHA, text)
        self.assertIn("```\n" + sums + "```\n", text)

    def test_leftover_draft_is_replaced(self):
        self.build_outputs()
        result, calls, _ = self.publish(ARCHESTRA_TEST_DRAFTS=TAG + "\n")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls[1], f"release delete {TAG} --repo archestra-ai/archestra --yes")
        self.assertTrue(calls[2].startswith(f"release create {TAG} "))

    def test_missing_or_unexpected_file_publishes_nothing(self):
        for names in (
            RELEASE_FILES[:-1], (*RELEASE_FILES, "archestra-linux-riscv64"),
            # A release without the apps is one from before them: never again.
            writer.FILES,
        ):
            with self.subTest(names=len(names)):
                for entry in (self.work / "dist").iterdir() if (self.work / "dist").exists() else []:
                    entry.unlink()
                self.build_outputs(names)
                result, calls, _ = self.publish()
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(any(call.startswith(("release create", "release upload", "release edit")) for call in calls))

    def test_failed_draft_creation_publishes_nothing(self):
        self.build_outputs()
        result, calls, _ = self.publish(ARCHESTRA_TEST_CREATE_STATUS="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(calls[-1].startswith("release create "))

    def test_lock_job_proceeds_only_for_the_version_on_main(self):
        for released, proceed in ((MAIN_VERSION, "true"), ("0.0.0", "false")):
            with self.subTest(released=released):
                result, _, outputs = self.run_step("lock", "Check main still has this version", ROOT, VERSION=released)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(outputs, {"proceed": proceed})

    def test_summary_gives_the_command_that_writes_the_lock_by_hand(self):
        summary = Path(self.temp.name) / "summary"
        result, _, _ = self.run_step("publish", "Describe the lock update", self.work, GITHUB_STEP_SUMMARY=str(summary))
        self.assertEqual(result.returncode, 0, result.stderr)
        text = summary.read_text()
        self.assertIn(f"gh release download {TAG} --repo archestra-ai/archestra --pattern SHA256SUMS --dir /tmp/{TAG}\n", text)
        command = f"python3 .github/scripts/desktop-release-lock.py --version {VERSION} --sums /tmp/{TAG}/SHA256SUMS"
        self.assertIn(command + "\n", text)
        # The printed command is one the writer accepts.
        self.build_outputs()
        listed = Path(self.temp.name) / "SHA256SUMS"
        listed.write_text("".join(f"{hashlib.sha256(content(name)).hexdigest()}  {name}\n" for name in writer.FILES))
        lock = Path(self.temp.name) / "release.lock.json"
        arguments = command.replace(f"/tmp/{TAG}/SHA256SUMS", str(listed)).split()[1:]
        subprocess.run(["python3", *arguments, "--output", str(lock)], cwd=ROOT, check=True, capture_output=True)
        self.assertIn(f'"version": "{VERSION}"', lock.read_text())


class ReleasePullRequestLabelTests(unittest.TestCase):
    """The lock job moves the merged release pull request from pending to tagged."""

    def run_step(self, pulls):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            calls = root / "calls"
            # `gh api` with --jq runs the filter on the fixture with jq, as gh does.
            write_fakes(root, {"gh": (
                'printf "%s\\n" "$*" >> "$ARCHESTRA_TEST_GH_CALLS"\n'
                'for ((i = 1; i <= $#; i++)); do\n'
                '  if [ "${!i}" = --jq ]; then j=$((i + 1)); printf "%s" "$ARCHESTRA_TEST_PULLS" | jq -r "${!j}"; exit; fi\n'
                "done\n"
            )})
            result = subprocess.run(
                ["bash", "-c", run_script("lock", "Mark the release pull request released")],
                cwd=ROOT, capture_output=True, text=True,
                env=os.environ | {
                    "PATH": f"{root}:{os.environ['PATH']}", "GITHUB_REPOSITORY": "archestra-ai/archestra",
                    "ARCHESTRA_TEST_GH_CALLS": str(calls), "ARCHESTRA_TEST_PULLS": json.dumps(pulls),
                    "VERSION": VERSION, "TAG": TAG, "GH_TOKEN": "fixture",
                    "PENDING": "autorelease(desktop): pending", "TAGGED": "autorelease(desktop): tagged",
                },
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            return [line for line in calls.read_text().splitlines() if line.startswith("api -X ")]

    @staticmethod
    def pull(number, title, labels, merged=True):
        return {"number": number, "title": title, "merged_at": "2026-12-18T00:00:00Z" if merged else None,
                "labels": [{"name": name} for name in labels]}

    def test_moves_only_the_merged_release_pull_request_of_this_version(self):
        pending = "autorelease(desktop): pending"
        calls = self.run_step([
            self.pull(7, f"chore(archestra-desktop): release {VERSION}", [pending]),
            self.pull(8, "chore(archestra-desktop): release 0.0.1", [pending]),
            self.pull(9, f"chore(archestra-desktop): release {VERSION}", [pending], merged=False),
            self.pull(10, f"chore(archestra-desktop): release {VERSION}", ["autorelease(desktop): tagged"]),
            self.pull(11, f"chore(main): release platform {VERSION}", ["autorelease: pending"]),
        ])
        self.assertEqual(calls, [
            "api -X POST repos/archestra-ai/archestra/issues/7/labels -f labels[]=autorelease(desktop): tagged --silent",
            "api -X DELETE repos/archestra-ai/archestra/issues/7/labels/autorelease%28desktop%29%3A%20pending --silent",
        ])

    def test_nothing_to_move_changes_nothing(self):
        self.assertEqual(self.run_step([]), [])


class LockPullRequestTests(unittest.TestCase):
    """The lock job's steps against a real remote. `gh` is the only fake."""

    BRANCH = "automation/desktop-release-lock"
    LOCK_FILE = "platform/desktop/release.lock.json"

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.origin = root / "origin.git"
        self.checkout = root / "checkout"
        self.binaries = root / "bin"
        self.calls = root / "gh-calls"
        self.summary = root / "summary"
        self.binaries.mkdir()
        write_fakes(self.binaries, {"gh": (
            'printf "%s\\n" "$*" >> "$ARCHESTRA_TEST_GH_CALLS"\n'
            'case "$1 $2" in\n'
            '  "api repos/archestra-ai/archestra/pulls?state=open&head=archestra-ai:automation/desktop-release-lock&base=main&per_page=1")\n'
            '    printf "%s" "$ARCHESTRA_TEST_EXISTING_PR" ;;\n'
            '  "pr create") echo "https://github.com/archestra-ai/archestra/pull/77" ;;\n'
            '  "pr view")\n'
            '    case "$*" in\n'
            '      *autoMergeRequest*) echo "$ARCHESTRA_TEST_AUTO_MERGE" ;;\n'
            '      *) echo "Lock pull request: https://github.com/archestra-ai/archestra/pull/77" ;;\n'
            '    esac ;;\n'
            '  "pr edit"|"pr merge"|"auth setup-git") ;;\n'
            "  *) exit 1 ;;\n"
            "esac\n"
        )})
        self.env = os.environ | {
            "PATH": f"{self.binaries}:{os.environ['PATH']}",
            "GIT_CONFIG_GLOBAL": str(root / "gitconfig"), "GIT_CONFIG_NOSYSTEM": "1",
            "ARCHESTRA_TEST_GH_CALLS": str(self.calls), "ARCHESTRA_TEST_EXISTING_PR": "",
            "GITHUB_REPOSITORY": "archestra-ai/archestra", "GH_REPO": "archestra-ai/archestra",
            "GITHUB_STEP_SUMMARY": str(self.summary),
            "BRANCH": self.BRANCH, "LOCK_FILE": self.LOCK_FILE,
        }
        self.git("init", "-q", "--bare", "-b", "main", str(self.origin), cwd=root)
        self.git("clone", "-q", str(self.origin), str(self.checkout), cwd=root)
        self.git("config", "user.email", "developer@example.test")
        self.git("config", "user.name", "Developer")
        scripts = self.checkout / ".github/scripts"
        scripts.mkdir(parents=True)
        for name in ("desktop-release-lock.py", "desktop-version.py"):
            (scripts / name).write_text((ROOT / ".github/scripts" / name).read_text())
        lock = self.checkout / self.LOCK_FILE
        lock.parent.mkdir(parents=True)
        lock.write_text(writer.render(writer.EMPTY))
        (lock.parent / "Cargo.toml").write_text('[package]\nname = "archestra_desktop"\nversion = "0.2.0"\n')
        self.git("add", "-A")
        self.git("commit", "-qm", "initial")
        self.git("push", "-q", "origin", "HEAD:main")

    def git(self, *args, cwd=None):
        return subprocess.check_output(
            ["git", *args], cwd=cwd or self.checkout, text=True, stderr=subprocess.STDOUT,
            env=getattr(self, "env", None),
        ).strip()

    def release(self, version):
        """The published files of a version, as `gh release download` leaves them."""
        self.runs = getattr(self, "runs", 0) + 1
        runner = Path(self.temp.name) / f"runner-{self.runs}"
        directory = runner / "release"
        directory.mkdir(parents=True)
        for name in RELEASE_FILES:
            (directory / name).write_bytes(content(name) + version.encode())
        (directory / "SHA256SUMS").write_text("".join(
            f"{hashlib.sha256(content(name) + version.encode()).hexdigest()}  {name}\n" for name in RELEASE_FILES
        ))
        return runner

    def run_lock_job(self, version, existing_pr="", auto_merge="false"):
        """The job's steps in order, in a fresh checkout as on a new runner."""
        self.calls.unlink(missing_ok=True)
        self.summary.unlink(missing_ok=True)
        runner = self.release(version)
        checkout = runner / "checkout"
        self.git("clone", "-q", str(self.origin), str(checkout), cwd=runner)
        env = self.env | {
            "RUNNER_TEMP": str(runner), "VERSION": version, "TAG": f"archestra-desktop-v{version}",
            "ARCHESTRA_TEST_EXISTING_PR": existing_pr, "ARCHESTRA_TEST_AUTO_MERGE": auto_merge,
            "GH_TOKEN": "fixture",
        }
        subprocess.run(
            ["bash", str(ROOT / ".github/actions/configure-git-identity/configure.sh")],
            cwd=checkout, env=env, check=True,
        )
        outputs = {}
        for name in (
            "Check main still has this version", "Prepare automation branch", "Write the release lock",
            "Commit and push update", "Open or update pull request",
        ):
            if name != "Check main still has this version" and outputs.get("proceed") != "true":
                continue
            if name == "Commit and push update" and outputs.get("changed") != "true":
                continue
            output = runner / "output"
            output.unlink(missing_ok=True)
            result = subprocess.run(
                ["bash", "-c", run_script("lock", name)], cwd=checkout, capture_output=True, text=True,
                env=env | {"GITHUB_OUTPUT": str(output), "TARGET": outputs.get("path", "")},
            )
            self.assertEqual(result.returncode, 0, f"{name}: {result.stderr}")
            if output.exists():
                outputs.update(line.split("=", 1) for line in output.read_text().splitlines())
        calls = self.calls.read_text().splitlines() if self.calls.exists() else []
        return outputs, calls

    def remote(self, *args):
        return self.git("--git-dir", str(self.origin), *args, cwd=Path(self.temp.name))

    def test_lock_pull_request_is_opened_from_the_automation_branch(self):
        outputs, calls = self.run_lock_job("0.2.0")
        self.assertEqual(outputs["changed"], "true")
        self.assertEqual(self.remote("diff", "--name-only", "main", self.BRANCH), self.LOCK_FILE)
        self.assertEqual(self.remote("rev-list", "--count", f"main..{self.BRANCH}"), "1")
        self.assertEqual(
            self.remote("log", "-1", "--format=%an <%ae>|%s", self.BRANCH),
            "archestra-automation-prs[bot] <222894074+archestra-automation-prs[bot]@users.noreply.github.com>|"
            "chore: update Archestra Desktop release lock to v0.2.0",
        )
        lock = self.remote("show", f"{self.BRANCH}:{self.LOCK_FILE}")
        self.assertEqual(lock + "\n", writer.render(writer.build("0.2.0", {
            name: hashlib.sha256(content(name) + b"0.2.0").hexdigest() for name in RELEASE_FILES
        })))
        created = [call for call in calls if call.startswith("pr create ")]
        self.assertEqual(len(created), 1)
        self.assertTrue(created[0].startswith(
            f"pr create --base main --head {self.BRANCH} --title chore: update Archestra Desktop release lock to v0.2.0 --body Pin "
        ))
        self.assertEqual([call for call in calls if call.startswith("pr merge")],
                         ["pr merge https://github.com/archestra-ai/archestra/pull/77 --repo archestra-ai/archestra --auto"])
        self.assertIn("Lock pull request: https://github.com/archestra-ai/archestra/pull/77", self.summary.read_text())

    def test_auto_merge_is_enabled_once(self):
        self.run_lock_job("0.2.0")
        (self.checkout / "platform/desktop/Cargo.toml").write_text('[package]\nname = "archestra_desktop"\nversion = "0.3.0"\n')
        self.git("commit", "-qam", "bump")
        self.git("push", "-q", "origin", "HEAD:main")
        _, calls = self.run_lock_job("0.3.0", existing_pr="77", auto_merge="true")
        self.assertFalse(any(call.startswith("pr merge") for call in calls))

    def test_open_pull_request_moves_to_the_next_version(self):
        self.run_lock_job("0.2.0")
        (self.checkout / "platform/desktop/Cargo.toml").write_text('[package]\nname = "archestra_desktop"\nversion = "0.3.0"\n')
        self.git("commit", "-qam", "bump")
        self.git("push", "-q", "origin", "HEAD:main")
        outputs, calls = self.run_lock_job("0.3.0", existing_pr="77")
        self.assertEqual(outputs["changed"], "true")
        self.assertEqual(self.remote("diff", "--name-only", "main", self.BRANCH), self.LOCK_FILE)
        self.assertIn('"version": "0.3.0"', self.remote("show", f"{self.BRANCH}:{self.LOCK_FILE}"))
        self.assertTrue(any(call.startswith("pr edit 77 --title chore: update Archestra Desktop release lock to v0.3.0 ") for call in calls))
        self.assertFalse(any(call.startswith("pr create") for call in calls))

    def test_rerun_after_the_merge_and_a_run_for_an_older_version_change_nothing(self):
        self.run_lock_job("0.2.0")
        self.remote("update-ref", "refs/heads/main", f"refs/heads/{self.BRANCH}")
        before = self.remote("rev-parse", self.BRANCH)
        outputs, calls = self.run_lock_job("0.2.0")
        self.assertEqual(outputs["changed"], "false")
        self.assertEqual(self.remote("rev-parse", self.BRANCH), before)
        self.assertFalse(any(call.startswith("pr ") for call in calls))
        outputs, calls = self.run_lock_job("0.1.0")
        self.assertEqual(outputs, {"proceed": "false"})
        self.assertEqual(calls, [])


class WorkflowPolicyTests(unittest.TestCase):
    def test_jobs(self):
        self.assertEqual(list(JOBS), ["build", "release-state", "sign-windows", "sign-macos", "publish", "lock"])
        self.assertEqual(SIGNING_JOBS, ["sign-windows", "sign-macos"])

    def test_every_action_is_locked_or_is_this_repository_s_own(self):
        uses = re.findall(r"^\s+(?:- )?uses: (\S+)", WORKFLOW, re.M)
        self.assertTrue(uses)
        locked = locked_dependencies(".github/workflows/build-desktop.yml")
        for action in uses:
            with self.subTest(action=action):
                if action.startswith("$/"):
                    self.assertRegex(action, r"^\$/\.github/actions/[a-z-]+$")
                else:
                    # The lockfile keys an action by repository and ref, without its path.
                    name, ref = action.lower().split("@", 1)
                    key = "/".join(name.split("/")[:2]) + "@" + ref
                    self.assertIn(key, locked)
                    self.assertRegex(locked[key], r"^sha1-[0-9a-f]{40}$")

    def test_remote_actions_are_ones_other_workflows_already_use(self):
        others = "".join(
            path.read_text() for path in (ROOT / ".github/workflows").glob("*.yml")
            if path.name != "build-desktop.yml"
        )
        # Microsoft's actions for Windows signing, reviewed for this workflow
        # and used by no other one, only in sign-windows.
        signing = {"azure/login", "azure/artifact-signing-action"}
        only_here = set()
        for action in re.findall(r"^\s+(?:- )?uses: ([^$\s]\S*@\S+)$", WORKFLOW, re.M):
            with self.subTest(action=action):
                if f"uses: {action}\n" not in others:
                    only_here.add(action.split("@", 1)[0])
                    self.assertTrue(f"uses: {action}\n" in JOBS["sign-windows"])
        self.assertEqual(only_here, signing)

    def test_permissions_are_minimal_and_credentials_never_persist(self):
        self.assertTrue("\npermissions: {}\n" in WORKFLOW)
        permissions = {
            job: re.findall(r"^      ([a-z-]+): (read|write)\b", text.split("    permissions:\n", 1)[1].split("\n    ", 1)[0] + "\n", re.M)
            for job, text in JOBS.items()
        }
        self.assertEqual(permissions, {
            "build": [("contents", "read")],
            "release-state": [("contents", "read")], "publish": [("contents", "write")], "lock": [("contents", "read")],
        } | {job: [("contents", "read")] for job in SIGNING_JOBS})
        # Only the signing jobs read the run's jobs: they wait for their builds.
        for job, text in JOBS.items():
            with self.subTest(job=job):
                self.assertEqual("      actions: read" in text, job in SIGNING_JOBS)
        # OIDC tokens: Azure login in sign-windows, the attestation in publish.
        for job, text in JOBS.items():
            with self.subTest(job=job):
                self.assertEqual("      id-token: write" in text, job in ("sign-windows", "publish"))
        self.assertEqual(WORKFLOW.count("uses: actions/checkout@"), WORKFLOW.count("persist-credentials: false"))
        for job, text in JOBS.items():
            with self.subTest(job=job):
                self.assertEqual("ARCHESTRA_RELEASER_GITHUB_APP" in text, job == "lock")
                self.assertTrue("timeout-minutes: " in text)
        # The job that holds the App key runs no cargo and no build output.
        self.assertFalse("cargo" in JOBS["lock"] or "github-download-artifact" in JOBS["lock"])

    def test_only_the_main_branch_of_this_repository_publishes(self):
        condition = (
            "    if: >-\n"
            "      github.repository == 'archestra-ai/archestra'\n"
            "      && github.ref == 'refs/heads/main'\n"
            "      && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')\n"
        )
        for job in ("release-state", "publish", "lock"):
            with self.subTest(job=job):
                self.assertTrue(condition in JOBS[job])
        for job in SIGNING_JOBS:
            with self.subTest(job=job):
                # Not after the builds: the approval is asked for when the run
                # starts, and the job waits for its own builds itself.
                self.assertTrue("    needs: [release-state]\n" in JOBS[job])
                self.assertTrue("    if: needs.release-state.outputs.published == 'false'\n" in JOBS[job])
                self.assertTrue("bash .github/scripts/desktop-wait-for-builds.sh\n" in JOBS[job])
                self.assertTrue(
                    JOBS[job].index("desktop-wait-for-builds.sh") < JOBS[job].index("github-download-artifact")
                )
        self.assertTrue(f"    needs: [build, release-state, {', '.join(SIGNING_JOBS)}]\n" in JOBS["publish"])
        # Only an unpublished version builds on main; a published one still
        # reaches publish and lock, which re-attempt their idempotent steps.
        self.assertTrue("    needs: [release-state]\n" in JOBS["build"])
        self.assertTrue(
            "      && (needs.release-state.outputs.published == 'false'\n"
            "        || (github.ref != 'refs/heads/main' && needs.release-state.result == 'skipped'))\n" in JOBS["build"]
        )
        self.assertTrue(
            "      && (needs.build.result == 'success' || needs.release-state.outputs.published == 'true')\n" in JOBS["publish"]
        )
        # A new version publishes only when every signing job succeeded.
        all_signed = " && ".join(f"needs.{job}.result == 'success'" for job in SIGNING_JOBS)
        self.assertTrue(
            f"      && (({all_signed})\n        || needs.release-state.outputs.published == 'true')\n" in JOBS["publish"]
        )
        self.assertTrue("    needs: [release-state, publish]\n" in JOBS["lock"])
        # A published version skips the signing jobs; lock still re-attempts its pull request.
        self.assertTrue("      && !cancelled()\n      && needs.publish.result == 'success'\n" in JOBS["lock"])
        # Pushes to main only: nothing is built or published from another branch's pushes.
        triggers = WORKFLOW.split("\non:\n", 1)[1].split("\npermissions:", 1)[0]
        self.assertEqual(re.findall(r"^  ([a-z_]+):", triggers, re.M), ["push", "workflow_dispatch"])
        self.assertEqual(triggers.count("    branches: [main]\n"), 1)
        self.assertTrue("  cancel-in-progress: false\n" in WORKFLOW)

    def test_only_the_signing_jobs_see_the_signing_secrets(self):
        for job, text in JOBS.items():
            with self.subTest(job=job):
                self.assertEqual("environment:" in text, job in SIGNING_JOBS)
                if job in SIGNING_JOBS:
                    self.assertTrue("    environment: archestra-cli-release\n" in text)
                self.assertEqual("secrets.AZURE_" in text, job == "sign-windows")
                self.assertEqual("secrets.APPLE_" in text, job == "sign-macos")

    def test_sign_macos_signs_both_macos_files_and_both_apps(self):
        sign = JOBS["sign-macos"]
        self.assertEqual(len(MACOS_FILES), 2)
        self.assertTrue("    runs-on: macos-latest\n" in sign)
        self.assertFalse("cargo" in sign)
        self.assertFalse("make-macos-app" in sign)
        # Artifact patterns are case-sensitive: one for the binaries, one for the apps.
        self.assertTrue("          pattern: archestra-darwin-*\n" in sign)
        self.assertTrue("          pattern: Archestra-darwin-*\n" in sign)
        self.assertTrue("        run: bash .github/scripts/desktop-sign-macos.sh dist\n" in sign)
        for name in ("APPLE_TEAM_ID", "APPLE_SIGNING_IDENTIFIER"):
            self.assertIn(f"{name}: ${{{{ secrets.{name} }}}}", sign)
        for name in MACOS_FILES + writer.APP_FILES:
            with self.subTest(name=name):
                self.assertTrue(f"          name: {name}\n          path: dist/{name}\n" in sign)

    def test_build_packages_the_app_of_each_macos_binary_only(self):
        build = JOBS["build"]
        rows = re.findall(r"- target: (\S+)\n\s+runner: \S+\n\s+file: (\S+)\n\s+runs-here: \S+\n(?:\s+app: (\S+)\n)?", build)
        self.assertEqual(len(rows), 6)
        self.assertEqual(
            {file: app for _, file, app in rows if app},
            {"archestra-darwin-arm64": "Archestra-darwin-arm64.dmg", "archestra-darwin-x86_64": "Archestra-darwin-x86_64.dmg"},
        )
        self.assertTrue("      - name: Package the macOS app\n        if: matrix.app\n" in build)
        self.assertTrue("      - name: Upload macOS app\n        if: matrix.app\n" in build)
        # The packaging signs nothing: only sign-macos holds the certificate.
        self.assertFalse("codesign" in build)

    def test_publish_downloads_attests_and_uploads_the_apps(self):
        publish = JOBS["publish"]
        self.assertTrue("          pattern: archestra-*\n" in publish)
        self.assertTrue("          pattern: Archestra-*\n" in publish)
        self.assertTrue("          subject-path: |\n            dist/archestra-*\n            dist/Archestra-*\n" in publish)
        self.assertIn("--with-app", run_script("publish", "Create and publish release"))
        # The lock job writes what the release has: a published release from
        # before the apps has none, and re-attempting its lock must not fail.
        self.assertNotIn("--with-app", JOBS["lock"])

    def test_sign_windows_signs_both_windows_files(self):
        sign = JOBS["sign-windows"]
        windows = [name for name in writer.FILES if "windows" in name]
        self.assertEqual(len(windows), 2)
        self.assertTrue("    runs-on: windows-latest\n" in sign)
        self.assertFalse("cargo" in sign)
        # The account, profile, endpoint and publisher are secrets, not code.
        for line in ("endpoint: ${{ secrets.AZURE_SIGNING_ENDPOINT }}",
                     "signing-account-name: ${{ secrets.AZURE_SIGNING_ACCOUNT }}",
                     "certificate-profile-name: ${{ secrets.AZURE_SIGNING_CERTIFICATE_PROFILE }}",
                     "SIGNING_PUBLISHER: ${{ secrets.AZURE_SIGNING_PUBLISHER }}"):
            self.assertIn(line, sign)
        self.assertTrue("          timestamp-rfc3161: http://timestamp.acs.microsoft.com\n" in sign)
        for name in windows:
            with self.subTest(name=name):
                self.assertTrue(f"          name: {name}\n          path: dist/{name}\n" in sign)
        # The verify step accepts exactly the two Windows files.
        self.assertTrue(",".join(sorted(windows)) in sign)

    def test_matrix_builds_the_six_served_files_from_locked_sources_without_a_cache(self):
        build = JOBS["build"]
        rows = re.findall(r"- target: (\S+)\n\s+runner: (\S+)\n\s+file: (\S+)\n", build)
        self.assertEqual(sorted(rows), sorted([
            ("aarch64-apple-darwin", "macos-latest-xlarge", "archestra-darwin-arm64"),
            ("x86_64-apple-darwin", "macos-latest-xlarge", "archestra-darwin-x86_64"),
            ("aarch64-unknown-linux-musl", "ubuntu-24.04-arm-32core", "archestra-linux-arm64"),
            ("x86_64-unknown-linux-musl", "ubuntu-24.04-16core", "archestra-linux-x86_64"),
            ("aarch64-pc-windows-msvc", "windows-latest", "archestra-windows-arm64.exe"),
            ("x86_64-pc-windows-msvc", "windows-latest", "archestra-windows-x86_64.exe"),
        ]))
        self.assertEqual(tuple(sorted(row[2] for row in rows)), writer.FILES)
        self.assertTrue('        run: cargo build --release --locked --target "$TARGET"\n' in build)
        self.assertTrue('          cache: "false"\n' in build)
        self.assertTrue('      AWS_LC_SYS_PREBUILT_NASM: "1"\n' in build)

    def test_package_step_puts_the_app_that_the_script_assembles_on_a_disk_image(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            program = root / "platform/desktop"
            (program / "scripts").mkdir(parents=True)
            (program / "target/served").mkdir(parents=True)
            (root / ".github").symlink_to(ROOT / ".github")
            (program / "target/served/archestra-darwin-arm64").write_bytes(content("archestra-darwin-arm64"))
            # Stand-ins: the app script copies the binary into a bundle, and
            # dmgbuild lists what it is asked to put on a disk image.
            (program / "scripts/make-macos-app.sh").write_text(
                'set -eu\nprintf "%s\\n" "$*" > "$CALLS.app"\n'
                'mkdir -p "$2/Archestra.app/Contents/MacOS"\ncp "$1" "$2/Archestra.app/Contents/MacOS/archestra"\n'
            )
            # The real disk image script, which runs dmgbuild with the layout.
            shutil.copy(ROOT / "platform/desktop/scripts/make-macos-dmg.sh", program / "scripts")
            binaries = root / "bin"
            binaries.mkdir()
            write_fakes(binaries, {"dmgbuild": 'printf "%s\\n" "$*" > "$CALLS.dmgbuild"\ntouch "${*: -1}"\n'})
            calls = root / "calls"
            result = subprocess.run(
                ["bash", "-c", run_script("build", "Package the macOS app")], cwd=program,
                capture_output=True, text=True,
                env=os.environ | {
                    "PATH": f"{binaries}:{os.environ['PATH']}", "CALLS": str(calls),
                    "FILE": "archestra-darwin-arm64", "APP": "Archestra-darwin-arm64.dmg",
                    "DMGBUILD": str(binaries / "dmgbuild"),
                },
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(
                Path(f"{calls}.app").read_text(),
                f"target/served/archestra-darwin-arm64 target/app/archestra-darwin-arm64 {MAIN_VERSION}\n",
            )
            self.assertEqual(
                Path(f"{calls}.dmgbuild").read_text(),
                f"-s {program.resolve()}/assets/macos/dmg-settings.py -D app=target/app/archestra-darwin-arm64/Archestra.app"
                f" -D icon={program.resolve()}/assets/archestra.icns"
                f" -D background={program.resolve()}/assets/macos/dmg-background.tiff"
                " Archestra target/served/Archestra-darwin-arm64.dmg\n",
            )
            self.assertTrue((program / "target/served/Archestra-darwin-arm64.dmg").exists())

    def test_rename_step_gives_each_target_its_served_name(self):
        for target, name in (
            ("aarch64-apple-darwin", "archestra-darwin-arm64"),
            ("x86_64-unknown-linux-musl", "archestra-linux-x86_64"),
            ("aarch64-pc-windows-msvc", "archestra-windows-arm64.exe"),
        ):
            with self.subTest(target=target), tempfile.TemporaryDirectory() as directory:
                built = Path(directory) / "target" / target / "release"
                built.mkdir(parents=True)
                (built / ("archestra.exe" if "windows" in target else "archestra")).write_bytes(content(name))
                subprocess.run(
                    ["bash", "-c", run_script("build", "Rename to the served file name")], cwd=directory,
                    check=True, capture_output=True, env=os.environ | {"TARGET": target, "FILE": name},
                )
                self.assertEqual((Path(directory) / "target/served" / name).read_bytes(), content(name))

SIGN_MACOS = ROOT / ".github/scripts/desktop-sign-macos.sh"
# Test values: the script holds no team ID or certificate name of its own.
TEAM_ID = "TEAMID0001"
IDENTIFIER = "test.example.cli"
IDENTITY_HASH = "0123456789ABCDEF0123456789ABCDEF01234567"
LOGIN_KEYCHAIN = "/Users/runner/Library/Keychains/login.keychain-db"


class SignMacosScriptTests(unittest.TestCase):
    """desktop-sign-macos.sh with fake security, codesign, xcrun, spctl and plutil.

    `ditto` and `hdiutil` are stand-ins too: a disk image here is a zip file,
    which they write and read with Python's zipfile.
    """

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.dist = root / "dist"
        self.binaries = root / "bin"
        self.runner = root / "runner"
        for directory in (self.dist, self.binaries, self.runner):
            directory.mkdir()
        self.calls = root / "calls"
        write_fakes(self.binaries, {
            # The search list holds the login keychain until the script changes it.
            "security": (
                'printf "security %s\\n" "$*" >> "$CALLS"\n'
                f'if [ "$*" = "list-keychains -d user" ]; then echo \'    "{LOGIN_KEYCHAIN}"\'; fi\n'
                'if [ "$1" = import ] && [ "${2##*.}" = p12 ]; then cp "$2" "$CALLS.p12"; fi\n'
                'if [ "$1" = find-identity ]; then printf "%s" "$FAKE_IDENTITIES"; fi\n'
            ),
            # Signing an app marks it, so the disk image that replaces the
            # unsigned one shows it; signing a binary changes its bytes, as
            # the real signature does.
            "codesign": (
                'printf "codesign %s\\n" "$*" >> "$CALLS"\n'
                'if [ "$1" = --verify ]; then exit "$FAKE_VERIFY_EXIT"; fi\n'
                'last="${*: -1}"\n'
                'if [ -d "$last" ]; then echo signed > "$last/Contents/_CodeSignature";\n'
                'elif [ "${last##*.}" != dmg ]; then echo signed >> "$last"; fi\n'
            ),
            "xcrun": (
                'printf "xcrun %s\\n" "$*" >> "$CALLS"\n'
                'if [ "$2" = submit ]; then\n'
                '  (cd "$(dirname "$3")" && python3 -c "import sys, zipfile; print(\\"\\n\\".join(sorted(zipfile.ZipFile(sys.argv[1]).namelist())))" "$3") >> "$CALLS.zip"\n'
                '  printf "%s" "$FAKE_NOTARY"; exit "$FAKE_NOTARY_EXIT"\n'
                'fi\n'
                'if [ "$1" = stapler ]; then exit "$FAKE_STAPLE_EXIT"; fi\n'
            ),
            "spctl": 'printf "spctl %s\\n" "$*" >> "$CALLS"\nexit "$FAKE_SPCTL_EXIT"\n',
            "xattr": 'printf "xattr %s\\n" "$*" >> "$CALLS"\n',
            # `plutil -extract KEY raw -o - FILE`.
            "plutil": (
                'printf "plutil %s\\n" "$*" >> "$CALLS"\n'
                'case "$2" in\n'
                '  CFBundleExecutable) echo archestra ;;\n'
                '  CFBundleIdentifier) echo "$FAKE_BUNDLE_ID" ;;\n'
                '  *) exit 1 ;;\n'
                'esac\n'
            ),
            "ditto": (
                'printf "ditto %s\\n" "$*" >> "$CALLS"\n'
                f'exec python3 {Path(__file__).resolve()} ditto "$@"\n'
            ),
            "hdiutil": (
                'printf "hdiutil %s\\n" "$*" >> "$CALLS"\n'
                f'exec python3 {Path(__file__).resolve()} hdiutil "$@"\n'
            ),
            "dmgbuild": (
                'printf "dmgbuild %s\\n" "$*" >> "$CALLS"\n'
                f'exec python3 {Path(__file__).resolve()} dmgbuild "$@"\n'
            ),
        })

    def app_image(self, cpu, executable=None, top="Archestra.app", served=None):
        """The build job's unsigned disk image of a CPU: the bare binary in a
        bundle, as its executable and as its served copy."""
        name = f"archestra-darwin-{cpu}"
        with zipfile.ZipFile(self.dist / f"Archestra-darwin-{cpu}.dmg", "w") as archive:
            archive.writestr(f"{top}/Contents/Info.plist", "<plist/>")
            archive.writestr(f"{top}/Contents/MacOS/archestra", content(name) if executable is None else executable)
            archive.writestr(f"{top}/Contents/Helpers/archestra", content(name) if served is None else served)
            archive.writestr("Applications", "")
            archive.writestr(".DS_Store", "layout")

    def sign(self, names=MACOS_FILES + writer.APP_FILES, executables=None, top="Archestra.app", served=None, **env):
        for entry in self.dist.iterdir():
            entry.unlink()
        for name in names:
            if name in writer.APP_FILES:
                cpu = name.removeprefix("Archestra-darwin-").removesuffix(".dmg")
                self.app_image(cpu, (executables or {}).get(cpu), top, (served or {}).get(cpu))
            else:
                (self.dist / name).write_bytes(content(name))
        self.calls.unlink(missing_ok=True)
        result = subprocess.run(
            ["bash", str(SIGN_MACOS), str(self.dist)], capture_output=True, text=True,
            env=os.environ | {
                "PATH": f"{self.binaries}:{os.environ['PATH']}", "RUNNER_TEMP": str(self.runner),
                "CALLS": str(self.calls), "DMGBUILD": str(self.binaries / "dmgbuild"), "FAKE_VERIFY_EXIT": "0", "FAKE_NOTARY_EXIT": "0",
                "FAKE_STAPLE_EXIT": "0", "FAKE_SPCTL_EXIT": "0", "FAKE_BUNDLE_ID": IDENTIFIER,
                "FAKE_NOTARY": '{"id": "sub-1", "status": "Accepted", "message": "Processing complete"}',
                "SIGNING_CERTIFICATE_BASE64": "cDEyIGZpbGU=", "SIGNING_CERTIFICATE_PASSWORD": "p12-password",
                "APPLE_TEAM_ID": TEAM_ID, "APPLE_SIGNING_IDENTIFIER": IDENTIFIER, "APPLE_ID": "dev@example.test", "APPLE_PASSWORD": "abcd-efgh-ijkl-mnop",
                "FAKE_IDENTITIES": (
                    f'  1) {IDENTITY_HASH} "Developer ID Application: Example Ltd ({TEAM_ID})"\n'
                    "     1 valid identities found\n"
                ),
            } | env,
        )
        calls = self.calls.read_text().splitlines() if self.calls.exists() else []
        return result, calls

    def assert_cleaned_up(self, calls):
        """The search list is back to the original, the keychain is gone, and nothing is left in RUNNER_TEMP."""
        searches = [call for call in calls if call.startswith("security list-keychains -d user -s ")]
        self.assertEqual(searches[-1], f"security list-keychains -d user -s {LOGIN_KEYCHAIN}")
        keychain = next(call for call in calls if call.startswith("security create-keychain ")).split()[-1]
        self.assertIn(f"security delete-keychain {keychain}", calls)
        self.assertEqual(list(self.runner.iterdir()), [])

    def test_signs_verifies_and_notarizes_both_files_and_staples_both_disk_images(self):
        result, calls = self.sign()
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertEqual(Path(f"{self.calls}.p12").read_bytes(), b"p12 file")
        keychain = next(call for call in calls if call.startswith("security create-keychain ")).split()[-1]
        self.assertIn(f"security list-keychains -d user -s {keychain} {LOGIN_KEYCHAIN}", calls)
        self.assertTrue(any(call.endswith(f"apple-developer-id-g2-ca.pem -k {keychain}") for call in calls))
        submits = [index for index, call in enumerate(calls) if call.startswith("xcrun notarytool submit ")]
        # The bare binaries in one zip, then each disk image as itself.
        self.assertEqual(len(submits), 3)
        self.assertTrue(calls[submits[0]].startswith(f"xcrun notarytool submit {self.runner}"))
        self.assertIn("/archestra-macos.zip ", calls[submits[0]])
        for name in MACOS_FILES:
            with self.subTest(name=name):
                path = f"{self.dist}/{name}"
                signs = [index for index, call in enumerate(calls) if call.startswith("codesign --force ") and call.endswith(path)]
                self.assertEqual(len(signs), 1)
                for option in ("--options runtime", "--timestamp", f"--identifier {IDENTIFIER}",
                               f"--keychain {keychain}", f"--sign {IDENTITY_HASH}"):
                    self.assertIn(option, calls[signs[0]])
                verify = next(call for call in calls if call.startswith("codesign --verify ") and call.endswith(path))
                self.assertIn(f'certificate leaf[subject.OU] = "{TEAM_ID}" and identifier "{IDENTIFIER}"', verify)
                self.assertLess(signs[0], submits[0])
        for cpu in ("arm64", "x86_64"):
            with self.subTest(cpu=cpu):
                app = f"/app-{cpu}/Archestra.app"
                image = f"/Archestra-darwin-{cpu}.dmg"
                signs = [index for index, call in enumerate(calls) if call.startswith("codesign --force ") and call.endswith(app)]
                self.assertEqual(len(signs), 1)
                for option in ("--options runtime", "--timestamp", f"--keychain {keychain}", f"--sign {IDENTITY_HASH}"):
                    self.assertIn(option, calls[signs[0]])
                # The app is signed under its CFBundleIdentifier, as a bundle.
                self.assertNotIn("--identifier", calls[signs[0]])
                verify = next(call for call in calls if call.startswith("codesign --verify ") and call.endswith(app))
                self.assertIn("--deep --strict", verify)
                self.assertIn(f'certificate leaf[subject.OU] = "{TEAM_ID}" and identifier "{IDENTIFIER}"', verify)
                # Copied out of the unsigned image without extended attributes,
                # which codesign refuses on an app, before it is signed.
                clear = calls.index(next(call for call in calls if call.startswith(f"xattr -cr {self.runner}/") and call.endswith(app)))
                self.assertLess(clear, signs[0])
                # Then the disk image of the signed app, laid out by
                # dmgbuild, signed itself, and submitted as itself.
                create = calls.index(next(call for call in calls if call.startswith("dmgbuild ") and call.endswith(image)))
                self.assertIn(f"-D app={self.runner}", calls[create])
                self.assertIn("/platform/desktop/assets/macos/dmg-settings.py ", calls[create])
                image_sign = calls.index(next(call for call in calls if call.startswith("codesign --force ") and call.endswith(image)))
                self.assertIn(f"--timestamp --keychain {keychain} --sign {IDENTITY_HASH}", calls[image_sign])
                submit = next(index for index in submits if calls[index].split()[3].endswith(image))
                self.assertLess(signs[0], create)
                self.assertLess(create, image_sign)
                # The app on the final image passes a strict check too.
                final = calls.index(next(call for call in calls if call.startswith("codesign --verify --deep --strict ")
                                         and call.endswith(f"/check-{cpu}/Archestra.app")))
                self.assertIn(f'certificate leaf[subject.OU] = "{TEAM_ID}" and identifier "{IDENTIFIER}"', calls[final])
                self.assertLess(image_sign, final)
                self.assertLess(final, submit)
                self.assertLess(image_sign, submit)
                # After the notarization: the ticket, then Gatekeeper's verdict.
                staple = calls.index(next(call for call in calls if call.startswith("xcrun stapler staple ") and call.endswith(image)))
                validate = calls.index(next(call for call in calls if call.startswith("xcrun stapler validate ") and call.endswith(image)))
                assess = calls.index(next(call for call in calls if call.startswith("spctl --assess --type open ") and call.endswith(image)))
                self.assertLess(max(submits), staple)
                self.assertLess(staple, validate)
                self.assertLess(validate, assess)
                # The signed disk image replaces the unsigned one, under the
                # same name. Its app's served copy is the signed bare binary
                # byte for byte: the program the deployment serves.
                signed = (self.dist / f"archestra-darwin-{cpu}").read_bytes()
                self.assertEqual(signed, content(f"archestra-darwin-{cpu}") + b"signed\n")
                with zipfile.ZipFile(self.dist / f"Archestra-darwin-{cpu}.dmg") as archive:
                    self.assertEqual(sorted(archive.namelist()), [
                        ".DS_Store", "Applications",
                        "Archestra.app/Contents/Helpers/archestra", "Archestra.app/Contents/Info.plist",
                        "Archestra.app/Contents/MacOS/archestra", "Archestra.app/Contents/_CodeSignature",
                    ])
                    self.assertEqual(archive.read("Archestra.app/Contents/Helpers/archestra"), signed)
        # The two bare binaries and the two disk images go to Apple.
        self.assertEqual(sorted(Path(f"{self.calls}.zip").read_text().split()), sorted([
            *MACOS_FILES,
            *(name for _ in ("arm64", "x86_64") for name in (".DS_Store", "Applications")),
            *(f"Archestra.app/Contents/{part}" for _ in ("arm64", "x86_64")
              for part in ("Helpers/archestra", "Info.plist", "MacOS/archestra", "_CodeSignature")),
        ]))
        self.assertIn(f"Signed and notarized: {' '.join(MACOS_FILES)} {' '.join(writer.APP_FILES)} (submissions sub-1 sub-1 sub-1)", result.stdout)
        self.assertNotIn("::warning::", result.stdout)
        self.assert_cleaned_up(calls)

    def test_an_app_under_another_identifier_is_signed_with_a_warning(self):
        result, calls = self.sign(FAKE_BUNDLE_ID="test.example.app")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("::warning::Archestra.app is signed as test.example.app", result.stdout)
        verify = next(call for call in calls if call.startswith("codesign --verify ") and call.endswith("/Archestra.app"))
        self.assertIn('identifier "test.example.app"', verify)

    def test_missing_or_unexpected_file_signs_nothing(self):
        for names in (
            MACOS_FILES[:1] + writer.APP_FILES, MACOS_FILES, MACOS_FILES + writer.APP_FILES[1:],
            (*MACOS_FILES, *writer.APP_FILES, "archestra-linux-x86_64"),
        ):
            with self.subTest(names=names):
                result, calls = self.sign(names)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(f"::error::Expected {','.join(writer.APP_FILES + MACOS_FILES)}", result.stdout)
                self.assertEqual(calls, [])

    def test_an_app_that_is_not_the_binary_of_its_cpu_signs_nothing(self):
        for executables, served, top, expected in (
            ({"x86_64": content("archestra-darwin-arm64")}, {}, "Archestra.app",
             "::error::Contents/MacOS/archestra of Archestra-darwin-x86_64.dmg is not archestra-darwin-x86_64"),
            ({}, {"arm64": b"another build\n"}, "Archestra.app",
             "::error::Contents/Helpers/archestra of Archestra-darwin-arm64.dmg is not archestra-darwin-arm64"),
            ({}, {}, "Other.app",
             "::error::Expected Applications and Archestra.app in Archestra-darwin-arm64.dmg, found: Applications,Other.app"),
        ):
            with self.subTest(expected=expected):
                result, calls = self.sign(executables=executables, served=served, top=top)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(expected, result.stdout)
                self.assertFalse(any(call.startswith(("codesign ", "xcrun ")) for call in calls))
                self.assert_cleaned_up(calls)

    def test_signs_only_with_exactly_one_identity(self):
        other = '  2) FEDCBA9876543210FEDCBA9876543210FEDCBA98 "Developer ID Application: Other Ltd (OTHER00001)"\n'
        for identities in ("     0 valid identities found\n",
                           f'  1) {IDENTITY_HASH} "Developer ID Application: Example Ltd ({TEAM_ID})"\n' + other):
            with self.subTest(identities=identities):
                result, calls = self.sign(FAKE_IDENTITIES=identities)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("::error::Expected one valid Developer ID Application identity", result.stdout)
                self.assertFalse(any(call.startswith(("codesign ", "xcrun ")) for call in calls))
                self.assert_cleaned_up(calls)

    def test_a_signature_that_fails_the_requirement_is_not_notarized(self):
        result, calls = self.sign(FAKE_VERIFY_EXIT="3")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any(call.startswith("xcrun ") for call in calls))
        self.assert_cleaned_up(calls)

    def test_notarization_must_be_accepted(self):
        for answer in ('{"id": "sub-2", "status": "Invalid"}', ""):
            with self.subTest(answer=answer):
                result, calls = self.sign(FAKE_NOTARY=answer, FAKE_NOTARY_EXIT="1")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("::error::Notarization did not succeed", result.stdout)
                # The log of a rejected submission explains why.
                self.assertEqual(any(call.startswith("xcrun notarytool log sub-2 ") for call in calls), bool(answer))
                self.assertFalse(any(call.startswith("xcrun stapler ") for call in calls))
                self.assert_cleaned_up(calls)

    def test_an_app_that_fails_stapling_or_gatekeeper_is_not_kept(self):
        for env in ({"FAKE_STAPLE_EXIT": "65"}, {"FAKE_SPCTL_EXIT": "3"}):
            with self.subTest(env=env):
                result, calls = self.sign(**env)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn("Signed and notarized", result.stdout)
                # The unsigned disk image stays: the job fails and replaces no artifact.
                with zipfile.ZipFile(self.dist / "Archestra-darwin-arm64.dmg") as archive:
                    self.assertNotIn("Archestra.app/Contents/_CodeSignature", archive.namelist())
                self.assert_cleaned_up(calls)


def fake_ditto(args):
    """`ditto -x -k ZIP DIR`, `ditto -c -k [--keepParent] SRC ZIP` and `ditto SRC DST`, for the tests."""
    if args[:2] == ["-x", "-k"]:
        with zipfile.ZipFile(args[2]) as archive:
            archive.extractall(args[3])
    elif args[:2] == ["-c", "-k"]:
        keep = args[2] == "--keepParent"
        source, target = (Path(args[3]), args[4]) if keep else (Path(args[2]), args[3])
        base = source.parent if keep else source
        with zipfile.ZipFile(target, "w") as archive:
            for path in sorted(source.rglob("*")):
                if path.is_file():
                    archive.write(path, path.relative_to(base).as_posix())
    else:
        shutil.copytree(args[0], args[1])


def fake_hdiutil(args):
    """`hdiutil attach … -mountpoint DIR IMAGE`, `hdiutil detach … DIR` and
    `hdiutil create … -srcfolder SRC … IMAGE`, for the tests: a disk image is a
    zip file of the volume's contents."""
    options = [arg for arg in args[1:] if arg != "-quiet"]
    if args[0] == "attach":
        with zipfile.ZipFile(options[-1]) as archive:
            archive.extractall(options[options.index("-mountpoint") + 1])
    elif args[0] == "detach":
        mounted = Path(options[-1])
        shutil.rmtree(mounted)
        mounted.mkdir()
    elif args[0] == "create":
        source = Path(options[options.index("-srcfolder") + 1])
        with zipfile.ZipFile(options[-1], "w") as archive:
            for path in sorted(source.rglob("*")):
                if path.is_file():
                    archive.write(path, path.relative_to(source).as_posix())
    else:
        raise SystemExit(f"hdiutil {args[0]}: not faked")


def fake_dmgbuild(args):
    """`dmgbuild -s SETTINGS -D app=APP -D icon=ICON -D background=IMAGE NAME DMG`,
    for the tests: the disk image (a zip file, as fake_hdiutil reads it) of the
    app, the Applications link and the layout."""
    app = Path(next(arg for arg in args if arg.startswith("app=")).removeprefix("app="))
    with zipfile.ZipFile(args[-1], "w") as archive:
        for path in sorted(app.rglob("*")):
            if path.is_file():
                archive.write(path, path.relative_to(app.parent).as_posix())
        archive.writestr("Applications", "")
        archive.writestr(".DS_Store", "layout")


def locked_dependencies(workflow):
    """Map each action the lockfile lists for a workflow to its locked commit."""
    text = (ROOT / ".github/workflows/actions.lock").read_text()
    section = text.split(f"    '{workflow}':\n", 1)[1]
    listed = re.findall(r"^        - '([^']+)'$", section.split("\n    '", 1)[0], re.M)
    dependencies = text.split("\ndependencies:\n", 1)[1]
    commits = dict(re.findall(r"^    '([^']+)':\n(?:        .*\n)*?        commit: '([^']+)'$", dependencies, re.M))
    return {action: commits[action] for action in listed}


if __name__ == "__main__":
    if sys.argv[1:2] == ["ditto"]:
        fake_ditto(sys.argv[2:])
    elif sys.argv[1:2] == ["hdiutil"]:
        fake_hdiutil(sys.argv[2:])
    elif sys.argv[1:2] == ["dmgbuild"]:
        fake_dmgbuild(sys.argv[2:])
    else:
        unittest.main()
