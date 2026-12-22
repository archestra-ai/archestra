"""Exercise queue job input classification and release tag selection."""

import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


tags = load("release-upgrade-tags")


class ClassificationTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "CI test")
        self.git("config", "user.email", "test@example.invalid")
        manifests = self.root / ".github/release-please"
        manifests.mkdir(parents=True)
        (self.root / "platform/desktop").mkdir(parents=True)
        self.platform = manifests / ".release-please-manifest.json"
        self.desktop = self.root / "platform/desktop/Cargo.toml"
        self.platform.write_text('{"platform":"1.5.0"}')
        self.desktop.write_text('[package]\nversion = "0.1.0"')
        self.base = self.commit()

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.root, text=True).strip()

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "-qm", "fixture", "--allow-empty")
        return self.git("rev-parse", "HEAD")

    def classify(self, branch="main", event="merge_group", error=False, backend="skip", **overrides):
        head = self.commit()
        group = {"base_ref": f"refs/heads/{branch}", "base_sha": self.base, "head_sha": head,
                 "head_ref": f"refs/heads/gh-readonly-queue/{branch}/pr-42-{head}", **overrides}
        payload = self.root / "event.json"
        payload.write_text(json.dumps({"merge_group": group} if event == "merge_group" else {}))
        result = subprocess.run(
            ["python3", str(ROOT / ".github/scripts/queue-job-inputs.py")], cwd=self.root,
            capture_output=True, text=True, env=os.environ | {
                "GITHUB_EVENT_PATH": str(payload), "GITHUB_EVENT_NAME": event, "GITHUB_SHA": head,
                "BASE_SHA": self.base, "CHECK_STATIC_INPUTS": "true",
            },
        )
        if error:
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, "")
            return
        self.assertEqual(result.returncode, 0, result.stderr)
        decisions = dict(line.split("=") for line in result.stdout.splitlines())
        self.assertEqual(decisions.pop("backend"), backend)
        self.assertEqual(set(decisions), {"platform", "desktop", "platform_rust", "ai_labs", "desktop_static", "ci_security"})
        self.assertTrue(set(decisions.values()) <= {"true", "false"})
        return {name for name, value in decisions.items() if value == "true"}

    def test_only_ci_and_image_inputs_trigger_the_policy_tests(self):
        for path in ("platform/backend/server.ts", "docs/intro.md", "platform/Dockerfile",
                     "platform/docker/scripts/build.mjs", "platform/.dockerignore", "tools/foo.Dockerfile",
                     ".github/workflows/deploy.yml", ".github/scripts/publish.py"):
            file = self.root / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text("changed")
            expected = set() if path.endswith((".ts", ".md")) else {"ci_security"}
            for event in ("pull_request", "merge_group"):
                with self.subTest(path=path, event=event):
                    scope = "full" if path.startswith("platform/backend/") and event == "merge_group" else "skip"
                    self.assertEqual(self.classify(event=event, backend=scope), expected)
            file.unlink()

    def test_new_cargo_members_trigger_dockerfile_checks_before_queue_entry(self):
        manifest = self.root / "platform/archestra-rs/Cargo.toml"
        manifest.parent.mkdir()
        manifest.write_text('[workspace]\nmembers = ["local-server"]')
        self.assertEqual(self.classify(event="pull_request"), {"platform_rust", "ci_security"})

    def test_pr_never_starts_application_suites_even_with_release_files(self):
        self.platform.write_text('{"platform":"1.6.0-rc.1"}')
        self.assertEqual(self.classify(event="pull_request"), {"ci_security"})

    def test_only_backend_source_selects_related_tests_in_the_queue(self):
        file = self.root / "platform/backend/src/auth/with space\nname.ts"
        file.parent.mkdir(parents=True)
        file.write_text("changed")
        self.classify(event="pull_request")
        for branch in ("main", "release/1.5"):
            self.classify(branch, backend="related")
        self.base = self.commit()
        file.rename(file.with_name("new.ts"))
        self.classify(backend="full")
        file.with_name("new.ts").unlink()
        self.classify(backend="full")

    def test_shared_typescript_selects_related_tests_in_the_queue(self):
        file = self.root / "platform/shared/consts.ts"
        file.parent.mkdir(parents=True)
        file.write_text("changed")
        self.classify(backend="related")

    def test_mixed_changes_widen_backend_coverage_only_for_shared_inputs(self):
        source = self.root / "platform/backend/src/feature.unit.test.ts"
        source.parent.mkdir(parents=True)
        source.write_text("changed")
        for path in ("platform/shared/package.json", "platform/pnpm-lock.yaml", "platform/backend/vitest.config.ts",
                     "platform/backend/src/test/setup.ts", "platform/backend/src/database/migrations/0001.sql",
                     "platform/e2e-tests/fixtures/app.json", ".github/workflows/on-pull-requests.yml"):
            with self.subTest(path=path):
                file = self.root / path
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text("changed")
                self.classify(backend="full")
                file.unlink()
        frontend = self.root / "platform/frontend/src/feature.ts"
        frontend.parent.mkdir(parents=True)
        frontend.write_text("changed")
        self.classify(backend="related")
        source.unlink()
        self.classify()

    def test_native_changes_on_feature_and_backport_require_backend_and_static_checks(self):
        for path in ("platform/archestra-rs/lib.rs", "ai-labs/main.rs", "platform/desktop/Cargo.lock"):
            file = self.root / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text("changed")
        self.platform.write_text('{ "platform": "1.5.0" }')
        for branch in ("main", "release/1.5"):
            self.assertEqual(self.classify(branch, backend="full"), {"platform_rust", "ai_labs", "desktop_static", "ci_security"})

    def test_rc_and_stable_release_run_all_suites_even_with_only_a_version_bump(self):
        for branch, version in (("main", "1.6.0-rc.1"), ("release/1.5", "1.5.1")):
            self.platform.write_text(json.dumps({"platform": version}))
            self.assertEqual(self.classify(branch, backend="full"), {"platform", "desktop", "ci_security"})

    def test_local_app_inputs_run_the_desktop_checks(self):
        page = self.root / "platform/frontend/src/local/main.tsx"
        page.parent.mkdir(parents=True)
        page.write_text("changed")
        self.assertEqual(self.classify(), {"desktop_static"})
        page.unlink()
        server = self.root / "platform/archestra-rs/local-server/src/lib.rs"
        server.parent.mkdir(parents=True)
        server.write_text("changed")
        self.assertEqual(self.classify(backend="full"), {"platform_rust", "desktop_static"})

    def test_desktop_only_release(self):
        self.desktop.write_text('[package]\nversion = "0.1.1"')
        self.assertEqual(self.classify(), {"desktop", "desktop_static"})

    def test_invalid_group_or_manifest_never_reports_skip(self):
        self.classify(base_sha="missing", error=True)
        self.classify(head_sha="a" * 40, error=True)
        self.classify(head_ref="refs/heads/main", error=True)
        self.desktop.write_text('[package]')
        self.classify(error=True)
        self.platform.unlink()
        self.classify("release/1.5", error=True)


class WorkflowPolicyTests(unittest.TestCase):
    def test_promotion_and_recovery_share_one_workflow_lock_per_sha(self):
        source = (ROOT / ".github/workflows/on-commits-to-main.yml").read_text()
        concurrency = source.split("\nconcurrency:\n", 1)[1].split("\njobs:\n", 1)[0]
        self.assertIn("  group: staging-publish-${{ github.sha }}\n", concurrency)
        self.assertIn("  cancel-in-progress: false\n", concurrency)

    def test_queue_prepares_images_and_main_deploys_only_after_success(self):
        conditions = {}
        for filename, jobs in {
            "platform-e2e-tests": ["staging-images"],
            "deploy-dev-platform-images": ["publish-dev-platform-image"],
            "on-commits-to-main": ["promote-staging-images", "deploy-dev-platform-images", "staging-revision",
                                   "deploy-to-staging-and-demo"],
        }.items():
            source = (ROOT / f".github/workflows/{filename}.yml").read_text()
            for job in jobs:
                body = source.split(f"\n  {job}:\n", 1)[1]
                guard = re.search(r"^    if: (.*(?:\n      .*)*)", body, re.M).group(1)
                conditions[job] = guard.removeprefix(">-").strip()
        program = r"""
const vm = require('node:vm');
const assert = require('node:assert/strict');
const conditions = JSON.parse(process.argv[1]);
const main = 'refs/heads/main', repo = 'archestra-ai/archestra';
function runs(job, event_name, {ref = main, repository = repo, staging = 'true', result = 'success',
                               publication = 'promoted', build = 'skipped', current = 'true', stopped = false} = {}) {
  const context = {github: {event_name, ref, repository, event: {merge_group: {base_ref: ref}}},
    cancelled: () => stopped,
    needs: {'platform-e2e-inputs': {outputs: {staging}},
      'promote-staging-images': {result, outputs: {publication}},
      'deploy-dev-platform-images': {result: build}}};
  const evaluate = key => vm.runInNewContext(conditions[key].replace(/needs\.([\w-]+)/g, "needs['$1']"), context);
  context.needs['staging-revision'] = {result: evaluate('staging-revision') ? 'success' : 'skipped', outputs: {deploy: current}};
  return evaluate(job);
}
for (const event of ['pull_request', 'merge_group', 'push', 'workflow_dispatch', 'schedule']) {
  assert.equal(runs('staging-images', event), event === 'merge_group');
  assert.equal(runs('publish-dev-platform-image', event), event === 'workflow_dispatch');
  assert.equal(runs('promote-staging-images', event), event === 'push');
  for (const result of ['success', 'failure', 'cancelled', 'skipped', '']) {
    // Empty output covers a docs-only push. A verification error cannot trigger a fallback.
    for (const publication of ['promoted', 'missing', '', 'invalid']) {
      const manual = event === 'workflow_dispatch';
      const push = event === 'push' && result === 'success';
      const rebuild = manual || (push && publication === 'missing');
      assert.equal(runs('deploy-dev-platform-images', event, {result, publication}), rebuild);
      for (const build of ['success', 'failure', 'skipped', 'cancelled']) {
        const ok = (rebuild && build === 'success') || (push && publication === 'promoted' && build === 'skipped');
        assert.equal(runs('deploy-to-staging-and-demo', event, {result, publication, build}), ok);
        if (push) assert.equal(runs('deploy-to-staging-and-demo', event, {result, publication, build, current: 'false'}), false);
      }
    }
  }
  for (const opts of [{ref: 'refs/heads/release/1.5'}, {repository: 'other/fork'}, {stopped: true}]) {
    assert.equal(runs('deploy-dev-platform-images', event, {...opts, publication: 'missing'}), false);
    assert.equal(runs('deploy-to-staging-and-demo', event, {...opts, publication: 'missing', build: 'success'}), false);
  }
}
for (const opts of [{ref: 'refs/heads/release/1.5'}, {repository: 'other/fork'}, {staging: 'false'}, {staging: ''}]) {
  assert.equal(runs('staging-images', 'merge_group', opts), false);
}
"""
        subprocess.run(["node", "-e", program, json.dumps(conditions)], check=True)

    def test_workflow_conditions_select_release_and_targeted_suites(self):
        # Evaluate the workflows' actual job and step conditions. Use a diff
        # that triggers every static job so a missing step guard is visible.
        conditions = {}
        for filename, jobs in {
            "on-pull-requests": {
                "platform": ["migration-kit-checks", "frontend-integration-tests"],
                "backend": ["backend-test-dependencies", "backend-unit-tests"],
                "full": ["openappa-native-tests", "backend-usage-limits-tests", "backend-connect-setup-tests"],
                "nightly": ["nightly-frontend-unit-tests"],
                "desktopImage": ["desktop-clean-image"], "desktopGate": ["desktop-checks-gate"],
                "mixed": ["ci-script-tests", "platform-lint-and-unit-tests", "platform-rust-checks",
                          "ai-labs-rust-checks", "desktop-checks", "helm-chart-linting-and-tests"],
            },
            "platform-e2e-tests": {
                "e2e": ["platform-e2e-k8s-tests", "platform-e2e-hibernation-tests",
                        "platform-e2e-lite-tests", "platform-quickstart-e2e-tests",
                        "platform-e2e-build", "platform-e2e-report"],
                "capture": ["docs-screenshot-capture"], "musl": ["platform-rust-napi-musl-smoke"],
                "gate": ["platform-e2e-merge-reports"], "placeholder": ["platform-e2e-build-placeholder"],
            },
            "database-migration-checks": {"migrations": ["validate"]},
        }.items():
            source = (ROOT / f".github/workflows/{filename}.yml").read_text()
            if filename == "platform-e2e-tests":
                self.assertIn("      - labeled\n", source.split("  merge_group:", 1)[0])
                requested = re.search(r"^          REQUESTED: (.*)$", source, re.M).group(1)
                self.assertIn('echo "platform=$REQUESTED" >> "$GITHUB_OUTPUT"', source)
            if filename == "database-migration-checks":
                migrations = re.search(r"^      should_run: (.*)$", source, re.M).group(1)
            for family, names in jobs.items():
                for job in names:
                    section = re.split(r"^  [\w-]+:\n", source.split(f"\n  {job}:\n", 1)[1], maxsplit=1, flags=re.M)[0]
                    job_if = re.search(r"^    if: (.*)$", section, re.M).group(1)
                    if family != "mixed":
                        conditions[job] = [family, job_if]
                        continue
                    for step in re.split(r"^      - name: ", section, flags=re.M)[1:]:
                        command = step.partition("        run: ")[2]
                        if not re.search(r"--test\b|unittest|\.test\.sh|cargo test|turbo check:ci|pnpm .*test:|pnpm build\b", command):
                            continue
                        name = step.splitlines()[0]
                        step_if = re.search(r"^        if: (.*)$", step, re.M)
                        self.assertIsNotNone(step_if, f"{job}: {name}")
                        target = "desktop" if job == "desktop-checks" or name == "Test CI and release scripts" else "platform"
                        if job in ("platform-rust-checks", "ai-labs-rust-checks"):
                            target = "full"
                        if job == "desktop-checks":
                            target = "desktopRust"
                        if name == "Test CI security policies":
                            target = "security"
                        conditions[f"{job}: {name}"] = [target, job_if, step_if.group(1)]
        program = r"""
const vm = require('node:vm');
const assert = require('node:assert/strict');
const [conditions, requested, migrations] = JSON.parse(process.argv[1]);
for (const [event_name, platform, desktop, ci = false, action = 'synchronize', label = '', migration = false, scope = 'skip'] of [
  ['merge_group', false, false, false, '', '', false, 'related'],
  ['merge_group', false, false, false, '', '', false, 'full'],
  ['pull_request', false, false, false, '', '', false, 'related'],
  ['pull_request', false, false, true], ['merge_group', false, false, true], ['merge_group', true, true, true],
  ['pull_request', false, false], ['merge_group', false, false],
  ['merge_group', true, true], ['merge_group', false, true],
  ['schedule', false, false], ['workflow_dispatch', false, false],
  ['pull_request', false, false, false, 'labeled', 'run-e2e'],
  ['pull_request', false, false, false, 'labeled', 'unrelated'],
  ['pull_request', false, false, false, 'synchronize', 'run-e2e'],
  ['pull_request', false, false, false, 'opened', '', true],
  ['pull_request', false, false, false, 'labeled', 'backport release/1.5', true],
  ['merge_group', false, false, false, '', '', true],
]) {
  const pr = event_name === 'pull_request';
  const e2e = platform || ['schedule', 'workflow_dispatch'].includes(event_name) || (pr && action === 'labeled' && label === 'run-e2e');
  const nightly = event_name === 'schedule';
  const backend = platform || nightly ? 'full' : scope;
  const expected = {platform, desktop, nightly, full: platform || nightly, desktopRust: desktop || nightly,
    desktopImage: desktop || pr, desktopGate: event_name === 'merge_group' || pr,
    backend: nightly || (event_name === 'merge_group' && backend !== 'skip'), security: ci && !desktop, e2e, placeholder: !e2e,
    capture: e2e && event_name !== 'schedule', musl: e2e && !pr, gate: !pr || e2e,
    migrations: platform || (pr && migration)};
  const outputs = {backend, ci_security: String(ci), platform: String(platform), desktop: String(desktop),
    platform_rust: String(!nightly), ai_labs: String(!nightly), desktop_static: String(!nightly)};
  const input = {result: 'success', outputs};
  const context = {github: {event_name, event: {action, label: {name: label}}},
    steps: {scope: {outputs: {should_run: String(migration)}}, release: {outputs: {platform: pr ? '' : String(platform)}}},
    runner: {os: 'Linux'}, always: () => true, cancelled: () => false,
    needs: {'changed-inputs': input, 'platform-e2e-inputs': input, 'backend-test-dependencies': input, detect: input}};
  const evaluate = guard => vm.runInNewContext(
    guard.replace(/^\$\{\{ (.*) \}\}$/, '$1').replace(/needs\.([\w-]+)/g, "needs['$1']"), context);
  outputs.run = event_name === 'merge_group' ? outputs.platform : String(evaluate(requested));
  outputs.should_run = evaluate(migrations);
  for (const [job, [family, ...guards]] of Object.entries(conditions)) {
    assert.equal(guards.every(evaluate), expected[family], `${job} on ${event_name} ${action} ${label} platform=${platform} desktop=${desktop}`);
  }
}
"""
        subprocess.run(["node", "-e", program, json.dumps([conditions, requested, migrations])], check=True)

    def test_desktop_pull_requests_run_the_windows_tests_and_the_clean_image(self):
        source = (ROOT / ".github/workflows/on-pull-requests.yml").read_text()
        # The jobs of a PR that leaves the program's inputs alone: its gate
        # must skip, or it would hold every such PR out of the queue.
        guards = {job: re.search(r"^    if: (.*)$", source.split(f"\n  {job}:\n", 1)[1], re.M).group(1)
                  for job in ("desktop-checks", "desktop-clean-image", "desktop-checks-gate")}
        program = r"""
const vm = require('node:vm');
const assert = require('node:assert/strict');
for (const [job, guard] of Object.entries(JSON.parse(process.argv[1]))) {
  for (const desktop_static of ['true', 'false', '']) {
    const context = {github: {event_name: 'pull_request'}, always: () => true,
      needs: {'changed-inputs': {outputs: {desktop: 'false', desktop_static}}}};
    assert.equal(vm.runInNewContext(guard.replaceAll('needs.changed-inputs', "needs['changed-inputs']"), context),
      desktop_static === 'true', `${job} ${desktop_static}`);
  }
}
"""
        subprocess.run(["node", "-e", program, json.dumps(guards)], check=True)

        step = source.split("      - name: Decide whether the tests run\n", 1)[1].split("\n      # ", 1)[0]
        script = re.sub(r"^ {10}", "", step.split("        run: |\n", 1)[1], flags=re.M)
        for event, full, static, systems in (
            ("pull_request", "false", "true", {"Linux", "Windows"}), ("pull_request", "false", "false", set()),
            ("merge_group", "false", "true", {"Linux"}), ("merge_group", "true", "true", {"Linux", "Windows", "macOS"}),
            ("schedule", "true", "false", {"Linux", "Windows", "macOS"}),
        ):
            for system in ("Linux", "Windows", "macOS"):
                with self.subTest(event=event, full=full, static=static, system=system), \
                        tempfile.NamedTemporaryFile("r") as output:
                    subprocess.run(["bash", "-e", "-c", script], check=True, env=os.environ | {
                        "GITHUB_EVENT_NAME": event, "FULL": full, "STATIC": static, "RUNNER_OS": system,
                        "GITHUB_OUTPUT": output.name})
                    self.assertEqual(output.read(), f"run={str(system in systems).lower()}\n")

    def test_queue_builds_only_native_dependencies_on_cache_miss(self):
        source = (ROOT / ".github/workflows/on-pull-requests.yml").read_text()
        job = source.split("\n  platform-lint-and-unit-tests:\n")[1].split("\n  platform-rust-checks:")[0]
        conditions = {}
        for step in job.split("      - name: ")[1:]:
            run = re.search(r"^        run: (pnpm (?:build|exec turbo build .*))$", step, re.M)
            if run:
                conditions[run.group(1)] = re.search(r"^        if: (.*)$", step, re.M).group(1)
        program = r"""
const assert = require('node:assert/strict');
const vm = require('node:vm');
const conditions = Object.entries(JSON.parse(process.argv[1]));
for (const [platform, usable, expected] of [
  ['false', 'true', []],
  ['false', 'false', ['pnpm exec turbo build --filter="@backend^..."']],
  ['true', '', ['pnpm build']],
]) {
  const context = {needs: {'changed-inputs': {outputs: {platform}}}, steps: {'native-cache': {outputs: {usable}}}};
  const commands = conditions.filter(([, expr]) => vm.runInNewContext(
    expr.replace(/\.(changed-inputs|native-cache)/g, "['$1']"), context)).map(([cmd]) => cmd);
  assert.deepEqual(commands, expected);
}
"""
        subprocess.run(["node", "-e", program, json.dumps(conditions)], check=True)


class ReleaseTagTests(unittest.TestCase):
    def test_newest_stable_tag_per_fetched_line(self):
        remote = ["platform-v1.3.9", "platform-v1.3.10", "platform-v1.4.2", "platform-v1.4.3-rc.1",
                  "platform-v1.5.0-rc.20", "platform-v1.40.1", "platform-v1.2.48"]
        self.assertEqual(tags.latest_stable_tags(remote, {"1.3", "1.4", "1.5"}),
                         ["platform-v1.3.10", "platform-v1.4.2"])
        self.assertEqual(tags.latest_stable_tags(remote, set()), [])

    def test_parses_ls_remote_output(self):
        output = ["abc\trefs/tags/platform-v1.4.2\n", "def\trefs/heads/main\n", ""]
        self.assertEqual(tags.parse_ls_remote(output), ["platform-v1.4.2"])

    def test_fetch_script_fetches_only_selected_tags(self):
        with tempfile.TemporaryDirectory() as directory:
            def git(*args, cwd):
                return subprocess.check_output(["git", *args], cwd=cwd, stderr=subprocess.DEVNULL).decode().strip()
            upstream, clone = Path(directory, "upstream"), Path(directory, "clone")
            upstream.mkdir()
            clone.mkdir()
            git("init", "-q", "-b", "main", cwd=upstream)
            git("config", "user.name", "CI test", cwd=upstream)
            git("config", "user.email", "test@example.invalid", cwd=upstream)
            for tag in ("platform-v1.3.9", "platform-v1.3.10", "platform-v1.4.0", "platform-v1.4.1-rc.1"):
                git("commit", "-q", "--allow-empty", "-m", tag, cwd=upstream)
                git("tag", tag, cwd=upstream)
            git("branch", "release/1.3", cwd=upstream)
            git("branch", "release/1.4", cwd=upstream)
            git("init", "-q", cwd=clone)
            git("fetch", "-q", "--no-tags", "--depth=1", str(upstream),
                "+refs/heads/release/*:refs/remotes/origin/release/*", cwd=clone)
            subprocess.run(
                ["bash", str(ROOT / ".github/scripts/fetch-release-upgrade-tags.sh"), str(upstream)],
                cwd=clone, check=True, capture_output=True, env=os.environ | {"GH_TOKEN": ""},
            )
            self.assertEqual(git("tag", "--list", cwd=clone).split(), ["platform-v1.3.10", "platform-v1.4.0"])


if __name__ == "__main__":
    unittest.main()
