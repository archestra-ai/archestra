"""Exercise real Git cherry-picks and pushes; fake only the GitHub API boundary."""

import importlib.util
import json
import re
import subprocess
import tempfile
import textwrap
import unittest
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlparse

SPEC = importlib.util.spec_from_file_location("backport", Path(__file__).with_name("backport.py"))
backport = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(backport)


class FakeGitHubBackporter(backport.Backporter):
    def __init__(self, checkout, pr):
        super().__init__("fixture/repository", checkout, ["release/1.3", "release/1.4"])
        self.pr = pr
        self.pulls = []
        self.comments = []
        self.merged_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        self.labels = [{"name": f"backport release/1.{minor}"} for minor in (2, 3, 4)] + [{"name": "bug"}]

    def api(self, endpoint, payload=None, *, method=None, paginate=False):
        if endpoint == "repos/fixture/repository":
            return {"default_branch": "main"}
        if endpoint == "repos/fixture/repository/pulls/42":
            return self.pr
        if "pulls?" in endpoint:
            query = parse_qs(urlparse(endpoint).query)
            pulls = [pr for pr in self.pulls if pr["base"] == query["base"][0]]
            if "head" in query:
                return [pr for pr in pulls if pr["head"] == query["head"][0].split(":")[1]]
            return [{**pr, "head": {"ref": pr["head"], "repo": {"full_name": self.repo}}} for pr in pulls]
        if endpoint.startswith("repos/fixture/repository/labels?"):
            return self.labels
        if "issues?" in endpoint:
            label = parse_qs(urlparse(endpoint).query)["labels"][0]
            issue = {"number": 42, "pull_request": {"merged_at": self.merged_at}, "updated_at": "2020-01-01T00:00:00Z"}
            return [issue] if any(item["name"] == label for item in self.pr["labels"]) else []
        if endpoint.endswith("/pulls") and payload:
            pr = {**payload, "state": "open", "html_url": "https://github.com/fixture/repository/pull/43"}
            self.pulls.append(pr)
            return pr
        if endpoint.endswith("/comments"):
            if payload:
                comment = {**payload, "id": len(self.comments) + 1, "user": {"type": "Bot"}}
                self.comments.append(comment)
                return comment
            return self.comments
        if "/issues/comments/" in endpoint and method == "PATCH":
            self.comments[int(endpoint.rsplit("/", 1)[1]) - 1].update(payload)
            return payload
        raise AssertionError((endpoint, payload, method, paginate))


class BackportTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.repo = self.root / "checkout"
        self.remote = self.root / "remote.git"
        subprocess.run(["git", "init", "--bare", "-q", str(self.remote)], check=True)
        subprocess.run(["git", "clone", "-q", str(self.remote), str(self.repo)], check=True, capture_output=True)
        self.git("config", "user.name", "Test")
        self.git("config", "user.email", "test@example.com")
        self.git("checkout", "-b", "main")
        (self.repo / "feature.txt").write_text("original\n")
        self.commit("initial")
        self.git("push", "origin", "main:main", "main:release/1.3", "main:release/1.4")
        (self.repo / "feature.txt").write_text("fixed\n")
        sha = self.commit("fix: correct feature")
        self.git("push", "origin", "main")
        self.pr = {"number": 42, "title": "fix: correct feature", "merged": True,
                   "base": {"ref": "main"}, "merge_commit_sha": sha,
                   "head": {"repo": {"full_name": "fixture/repository"}},
                   "labels": [{"name": "backport release/1.3"}]}
        self.bot = FakeGitHubBackporter(self.repo, self.pr)

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.repo, stderr=subprocess.PIPE, text=True).strip()

    def commit(self, message):
        self.git("add", ".")
        self.git("commit", "-qm", message)
        return self.git("rev-parse", "HEAD")

    def test_fork_and_deleted_source_repositories_backport_the_merge_commit(self):
        for number, repository in enumerate([{"full_name": "contributor/fork"}, None], start=1):
            with self.subTest(repository=repository):
                self.pr["head"]["repo"] = repository
                self.bot.poll()
                self.assertEqual(len(self.bot.pulls), 1)
                self.assertEqual(self.bot.pulls[0]["base"], "release/1.3")
                self.git("fetch", "origin")
                ref = "origin/backport/release-1.3/pr-42"
                self.assertEqual(self.git("show", ref + ":feature.txt"), "fixed")
                self.assertIn(f"(cherry picked from commit {self.pr['merge_commit_sha']})",
                              self.git("show", "-s", "--format=%B", ref))
                if number == 1:
                    self.setUp()

    def test_label_before_merge_is_processed_by_later_scan_once(self):
        self.pr["merged"] = False
        self.bot.poll()
        self.assertEqual(self.bot.pulls, [])
        self.pr["merged"] = True
        self.bot.poll()
        self.bot.poll()
        self.assertEqual(len(self.bot.pulls), 1)
        self.assertEqual(self.bot.pulls[0]["base"], "release/1.3")

    def test_opens_a_backport_with_provenance_without_changing_stable(self):
        stable = self.git("rev-parse", "origin/release/1.3")
        self.bot.run(42)
        self.assertEqual(len(self.bot.pulls), 1)
        pr = self.bot.pulls[0]
        self.assertEqual(pr["base"], "release/1.3")
        self.assertNotIn("draft", pr)
        self.git("fetch", "origin")
        ref = "origin/backport/release-1.3/pr-42"
        self.assertEqual(self.git("show", ref + ":feature.txt"), "fixed")
        self.assertIn(f"(cherry picked from commit {self.pr['merge_commit_sha']})", self.git("show", "-s", "--format=%B", ref))
        self.assertEqual(self.git("rev-parse", "origin/release/1.3"), stable)
        self.assertEqual(self.git("branch", "--show-current"), "main")
        self.assertEqual(len(self.git("worktree", "list", "--porcelain").split("worktree ")) - 1, 1)

    def test_backport_inherits_configured_committer_and_preserves_source_author(self):
        configure = Path(__file__).resolve().parents[1] / "actions/configure-git-identity/configure.sh"
        subprocess.run(["bash", str(configure)], cwd=self.repo, check=True)
        self.bot.run(42)
        self.git("fetch", "origin")
        ref = "origin/backport/release-1.3/pr-42"
        self.assertEqual(self.git("show", "-s", "--format=%an <%ae>", ref), "Test <test@example.com>")
        self.assertEqual(
            self.git("show", "-s", "--format=%cn <%ce>", ref),
            "archestra-automation-prs[bot] <222894074+archestra-automation-prs[bot]@users.noreply.github.com>",
        )

    def test_duplicate_event_and_closed_pr_do_not_create_duplicates(self):
        self.bot.run(42)
        self.bot.pulls[0]["state"] = "closed"
        self.bot.run(42)
        self.assertEqual(len(self.bot.pulls), 1)
        self.assertEqual(len(self.bot.comments), 1)

    def test_resumes_after_push_succeeded_but_pr_creation_failed(self):
        self.bot.create_branch(target="release/1.3", branch="backport/release-1.3/pr-42",
                               sha=self.pr["merge_commit_sha"], is_merge=False)
        self.bot.run(42)
        self.assertEqual(len(self.bot.pulls), 1)

    def test_conflict_reports_manual_action_without_pushing(self):
        self.git("checkout", "-b", "stable", "origin/release/1.3")
        (self.repo / "feature.txt").write_text("stable changed independently\n")
        self.commit("fix: stable divergence")
        self.git("push", "origin", "HEAD:release/1.3")
        self.git("checkout", "main")
        self.bot.run(42)
        self.bot.run(42)
        self.assertEqual(self.bot.pulls, [])
        self.assertEqual(len(self.bot.comments), 1)
        self.assertIn("conflicts", self.bot.comments[0]["body"])
        self.assertEqual(self.git("ls-remote", "--heads", "origin", "refs/heads/backport/*"), "")

    def diverge_stable(self):
        self.git("checkout", "-b", "stable", "origin/release/1.3")
        (self.repo / "feature.txt").write_text("stable changed independently\n")
        self.commit("fix: stable divergence")
        self.git("push", "origin", "HEAD:release/1.3")
        self.git("checkout", "main")

    def test_conflict_is_handed_to_the_agent_once(self):
        self.diverge_stable()
        self.bot.agent_enabled = True
        self.bot.poll()
        self.assertEqual(self.bot.agent_requests, [{
            "pull_request": 42, "target": "release/1.3", "commit": self.pr["merge_commit_sha"],
            "merge_commit": False, "has_migrations": False, "comment_id": 1}])
        # The comment says the agent is starting, not to resolve it by hand.
        self.assertIn("Starting the Backport Fixer agent", self.bot.comments[0]["body"])
        self.assertNotIn("Resolve it manually", self.bot.comments[0]["body"])
        # backport-fixer.py claims the comment once the run starts; later scans
        # leave the agent's progress alone and request no second run.
        claimed = self.bot.comments[0]["body"].replace("\n", f"\n{backport.AGENT_MARKER}\n", 1)
        self.bot.comments[0]["body"] = claimed
        self.bot.agent_requests = []
        # Agent-owned requests are skipped before any cherry-pick.
        self.bot.create_branch = lambda **_: self.fail("cherry-picked a request the agent owns")
        self.bot.poll()
        self.bot.run(42)
        self.assertEqual(self.bot.agent_requests, [])
        self.assertEqual(self.bot.comments[0]["body"], claimed)
        self.assertEqual(len(self.bot.comments), 1)

    def test_restart_replaces_the_agent_run(self):
        self.diverge_stable()
        self.bot.agent_enabled = True
        self.bot.run(42)
        self.bot.comments[0]["body"] += f"\n{backport.AGENT_MARKER}"
        self.bot.agent_requests = []
        self.bot.restart_agent = True
        self.bot.run(42)
        self.assertEqual(len(self.bot.agent_requests), 1)
        self.assertNotIn(backport.AGENT_MARKER, self.bot.comments[0]["body"])

    def test_conflict_requests_no_agent_when_disabled(self):
        self.diverge_stable()
        self.bot.poll()
        self.assertEqual(self.bot.agent_requests, [])
        self.assertIn("Resolve it manually", self.bot.comments[0]["body"])

    def test_conflict_over_the_agent_cap_asks_for_manual_action(self):
        self.diverge_stable()
        self.bot.agent_enabled = True
        self.bot.agent_requests = [{}] * backport.MAX_AGENT_REQUESTS
        self.bot.run(42)
        self.assertEqual(len(self.bot.agent_requests), backport.MAX_AGENT_REQUESTS)
        self.assertIn("Resolve it manually", self.bot.comments[0]["body"])

    def test_pr_merged_after_the_runs_fetch_is_still_backported(self):
        # The default branch is fetched once per run; a PR merged later in a
        # long scan is not on the fetched ref yet.
        stale = self.git("rev-parse", "origin/main")
        self.bot.default_branch = "main"
        (self.repo / "other.txt").write_text("fixed\n")
        self.pr["merge_commit_sha"] = self.commit("fix: correct other feature")
        self.git("push", "origin", "main")
        self.git("update-ref", "refs/remotes/origin/main", stale)
        self.bot.run(42)
        self.assertEqual(len(self.bot.pulls), 1)

    def test_schema_changes_are_not_automatically_backported(self):
        schema = self.repo / "platform/backend/src/database/migrations/0001_change.sql"
        schema.parent.mkdir(parents=True)
        schema.write_text("ALTER TABLE example ADD COLUMN value text;")
        self.pr["merge_commit_sha"] = self.commit("fix: schema change")
        self.git("push", "origin", "main")
        self.bot.run(42)
        self.assertEqual(self.bot.pulls, [])
        self.assertIn("schema migrations", self.bot.comments[0]["body"])

    def test_schema_changes_automatically_delegate_to_backport_fixer_on_injected_13_plus_lines(self):
        # Enable release/1.2 (pre-1.3, never eligible), release/1.3 (injected),
        # release/1.4 (not yet injected), and release/1.5 (injected).
        self.git("push", "origin", "main:release/1.2")

        for script in (backport.MIGRATION_BACKPORT_SCRIPT, backport.STAGE_PENDING_SCRIPT):
            target_file = self.repo / script
            target_file.parent.mkdir(parents=True, exist_ok=True)
            target_file.write_text("// migration backport tooling\n")
        self.commit("feat: add migration backport tooling")
        self.git("push", "origin", "main:main", "main:release/1.3", "main:release/1.5")

        self.bot.targets.update({"release/1.2", "release/1.5"})
        self.bot.labels.append({"name": "backport release/1.5"})

        schema = self.repo / "platform/backend/src/database/migrations/0001_change.sql"
        schema.parent.mkdir(parents=True, exist_ok=True)
        schema.write_text("ALTER TABLE example ADD COLUMN value text;")
        self.pr["merge_commit_sha"] = self.commit("fix: schema change")
        self.git("push", "origin", "main")

        # With only `backport release/X.Y` labels (no extra opt-in label needed):
        # - release/1.2 fails as pre-1.3
        # - release/1.4 fails because tooling hasn't been backported to release/1.4 yet
        # - release/1.3 & release/1.5 automatically delegate to the Backport Fixer agent!
        self.pr["labels"] = [
            {"name": "backport release/1.2"},
            {"name": "backport release/1.3"},
            {"name": "backport release/1.4"},
            {"name": "backport release/1.5"},
        ]
        self.bot.agent_enabled = True
        self.bot.run(42)
        self.assertEqual(self.bot.pulls, [])
        self.assertEqual(
            [(req["target"], req["has_migrations"]) for req in self.bot.agent_requests],
            [("release/1.3", True), ("release/1.5", True)],
        )
        bodies = {c["body"].split("\n", 1)[0]: c["body"] for c in self.bot.comments}
        self.assertIn("before `release/1.3` exclude schema migrations", bodies["<!-- archestra-backport:42:release/1.2 -->"])
        self.assertIn("does not yet include the migration-backport tooling", bodies["<!-- archestra-backport:42:release/1.4 -->"])
        self.assertIn("Starting the Backport Fixer agent", bodies["<!-- archestra-backport:42:release/1.3 -->"])
        self.assertIn("Starting the Backport Fixer agent", bodies["<!-- archestra-backport:42:release/1.5 -->"])

        # Once the tooling PR is injected onto release/1.4, release/1.4 delegates automatically too!
        self.git("push", "origin", "origin/release/1.3:refs/heads/release/1.4")
        self.bot.agent_requests = []
        self.bot.run(42, "release/1.4")
        self.assertEqual(
            [(req["target"], req["has_migrations"]) for req in self.bot.agent_requests],
            [("release/1.4", True)],
        )
        bodies = {c["body"].split("\n", 1)[0]: c["body"] for c in self.bot.comments}
        self.assertIn("Starting the Backport Fixer agent", bodies["<!-- archestra-backport:42:release/1.4 -->"])

    def test_ts_only_schema_change_without_sql_migration_cherry_picks_normally(self):
        ts_schema = self.repo / "platform/backend/src/database/schemas/agent.ts"
        ts_schema.parent.mkdir(parents=True, exist_ok=True)
        ts_schema.write_text("export type AgentJsonMeta = { version: 2 };\n")
        self.pr["merge_commit_sha"] = self.commit("fix(types): narrow JSONB schema $type annotation")
        self.git("push", "origin", "main")
        self.bot.agent_enabled = True
        self.bot.run(42)
        self.assertEqual(self.bot.agent_requests, [])
        self.assertEqual({pr["base"] for pr in self.bot.pulls}, {"release/1.3"})

    def test_unmerged_or_non_main_source_is_rejected(self):
        self.pr["merged"] = False
        with self.assertRaisesRegex(ValueError, "Only merged"):
            self.bot.run(42)
        self.pr["merged"] = True
        self.pr["base"]["ref"] = "release/1.3"
        with self.assertRaisesRegex(ValueError, "Only merged"):
            self.bot.run(42)

    def test_no_label_is_noop_and_labels_added_after_merge_work(self):
        self.pr["labels"] = []
        self.bot.run(42)
        self.assertEqual(self.bot.pulls, [])
        self.pr["labels"] = [{"name": "backport release/1.3"}, {"name": "backport release/1.4"}]
        self.bot.run(42)
        self.assertEqual({pr["base"] for pr in self.bot.pulls}, {"release/1.3", "release/1.4"})

    def test_unknown_target_is_not_pushed(self):
        self.bot.run(42, "release/9.9")
        self.assertEqual(self.bot.pulls, [])
        self.assertIn("not enabled", self.bot.comments[0]["body"])

    def test_upcoming_line_says_the_label_is_picked_up_later(self):
        self.git("push", "origin", "origin/release/1.4:refs/heads/release/1.6")
        self.bot.run(42, "release/1.6")
        self.assertEqual(self.bot.pulls, [])
        body = self.bot.comments[0]["body"]
        self.assertIn("once `platform-v1.6.0` is published", body)
        self.assertNotIn("by hand if", body)

    def test_older_line_still_points_to_a_hand_made_backport(self):
        self.bot.run(42, "release/1.2")
        self.assertIn("open one by hand", self.bot.comments[0]["body"])

    def test_existing_unrelated_branch_is_not_overwritten(self):
        self.git("push", "origin", "origin/release/1.3:refs/heads/backport/release-1.3/pr-42")
        self.bot.run(42)
        self.assertEqual(self.bot.pulls, [])
        self.assertIn("already exists", self.bot.comments[0]["body"])

    def test_already_present_patch_does_not_open_empty_pr(self):
        self.git("push", "origin", "main:release/1.3")
        self.bot.run(42)
        self.assertEqual(self.bot.pulls, [])
        self.assertIn("already present", self.bot.comments[0]["body"])

    def test_merge_commit_cherry_picks_first_parent_diff(self):
        self.git("checkout", "-b", "feature")
        (self.repo / "merge-feature.txt").write_text("feature\n")
        self.commit("fix: merged feature")
        self.git("checkout", "main")
        (self.repo / "main-only.txt").write_text("main only\n")
        self.commit("feat: main only")
        self.git("merge", "--no-ff", "feature", "-m", "fix: merge feature")
        self.pr["merge_commit_sha"] = self.git("rev-parse", "HEAD")
        self.git("push", "origin", "main")
        self.bot.run(42)
        self.git("fetch", "origin")
        ref = "origin/backport/release-1.3/pr-42"
        self.assertEqual(self.git("show", ref + ":merge-feature.txt"), "feature")
        self.assertEqual(self.git("show", ref + ":feature.txt"), "original")

    def test_poll_recovers_old_label_requests_and_skips_existing_backports(self):
        self.bot.poll()
        self.bot.poll()
        self.assertEqual(len(self.bot.pulls), 1)
        self.assertEqual(len(self.bot.comments), 1)

    def test_poll_answers_labels_for_targets_that_are_not_enabled(self):
        self.pr["labels"] = [{"name": "backport release/1.2"}, {"name": "backport release/1.4"}]
        self.bot.poll()
        self.bot.poll()
        self.assertEqual([pr["base"] for pr in self.bot.pulls], ["release/1.4"])
        notices = [comment["body"] for comment in self.bot.comments if "release/1.2" in comment["body"]]
        self.assertEqual(len(notices), 1)
        self.assertIn("not enabled", notices[0])
        self.assertEqual(self.git("ls-remote", "--heads", "origin", "refs/heads/backport/release-1.2/*"), "")

    def test_poll_leaves_old_or_hand_made_disabled_target_requests_alone(self):
        self.pr["labels"] = [{"name": "backport release/1.2"}]
        self.bot.merged_at = "2020-01-01T00:00:00Z"
        self.bot.poll()
        self.assertEqual(self.bot.comments, [])
        self.bot.merged_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        self.bot.pulls.append({"base": "release/1.2", "head": "backport/release-1.2/pr-42", "state": "open"})
        self.bot.poll()
        self.assertEqual(self.bot.comments, [])

    def test_poll_ignores_closed_unmerged_requests(self):
        self.pr["merged"] = False
        self.bot.poll()
        self.assertEqual(self.bot.pulls, [])

    def test_untrusted_title_is_data_not_shell_code(self):
        self.pr["title"] = "fix: $(touch SHOULD_NOT_EXIST) `touch ALSO_NOT_EXIST`"
        self.bot.run(42)
        self.assertFalse((self.repo / "SHOULD_NOT_EXIST").exists())
        self.assertFalse((self.repo / "ALSO_NOT_EXIST").exists())
        self.assertIn("$(touch", self.bot.pulls[0]["title"])


class WorkflowPolicyTests(unittest.TestCase):
    def test_event_gate_only_allows_trusted_merged_backport_requests(self):
        workflow = Path(__file__).parents[1] / "workflows/backport.yml"
        condition = next(line.split("if: ", 1)[1] for line in workflow.read_text().splitlines()
                         if line.startswith("    if: "))
        program = r"""
const vm = require('node:vm');
const assert = require('node:assert/strict');
const condition = process.argv[1];
function allowed(eventName, {merged = true, base = 'main', label = 'backport release/1.3', repo = 'archestra-ai/archestra', headRepo = 'archestra-ai/archestra'} = {}) {
  const github = {repository: repo, event_name: eventName, event: {repository:{default_branch:'main'}}};
  if (eventName === 'pull_request') {
    github.event.pull_request = {merged, base:{ref:base}, head:{repo:headRepo === null ? null : {full_name:headRepo}}};
    github.event.label = {name:label};
  }
  return vm.runInNewContext(condition, {github, startsWith:(value, prefix) => value.startsWith(prefix)});
}
for (const eventName of ['push', 'schedule', 'workflow_dispatch', 'pull_request']) {
  assert.equal(allowed(eventName), true, eventName);
  assert.equal(allowed(eventName, {repo:'contributor/fork'}), false, eventName);
}
assert.equal(allowed('pull_request', {merged:false}), false);
// Fork label events carry no secrets; the scheduled poll backports those PRs.
assert.equal(allowed('pull_request', {headRepo:'contributor/fork'}), false);
assert.equal(allowed('pull_request', {base:'release/1.3'}), false);
assert.equal(allowed('pull_request', {label:'bug'}), false);
assert.equal(allowed('pull_request', {label:'not-backport release/1.3'}), false);
"""
        subprocess.run(["node", "-e", program, condition], check=True)

    def test_expensive_checks_run_in_merge_queue_only(self):
        workflow = Path(__file__).parents[1] / "workflows/on-pull-requests.yml"
        lines = workflow.read_text().splitlines()
        jobs = [
            "migration-kit-checks",
            "platform-lint-and-unit-tests",
            "platform-rust-checks",
            "openappa-native-tests",
            "ai-labs-rust-checks",
            "desktop-checks",
            "desktop-clean-image",
            "changed-inputs",
            "backend-unit-tests",
            "backend-connect-setup-tests",
            "backend-unit-tests-gate",
            "frontend-integration-tests",
            "frontend-integration-tests-gate",
            "helm-chart-linting-and-tests",
        ]
        conditions = {}
        for job in jobs:
            start = lines.index(f"  {job}:") + 1
            end = next((i for i in range(start, len(lines))
                        if re.match(r"^  [\w-]+:$", lines[i])), len(lines))
            condition = next((line.split("if: ", 1)[1] for line in lines[start:end]
                              if line.startswith("    if: ")), None)
            self.assertIsNotNone(condition, job)
            conditions[job] = re.sub(r"^\$\{\{ (.*) \}\}$", r"\1", condition)
        program = r"""
const vm = require('node:vm');
const assert = require('node:assert/strict');
const conditions = JSON.parse(process.argv[1]);
for (const [job, condition] of Object.entries(conditions)) {
  // Job ids contain hyphens, so rewrite needs.<id> as an index.
  const indexed = condition.replace(/needs\.([\w-]+)/g, "needs['$1']");
  const pullRequest = (login, ref, headRepo, desktop = 'true') => vm.runInNewContext(indexed, {
    github: {event_name: 'pull_request', repository: 'archestra-ai/archestra', event: {pull_request: {user: {login}, head: {ref, repo: {full_name: headRepo}}}}},
    needs: {'changed-inputs': {result: 'success', outputs: {desktop}}},
    startsWith: (value, prefix) => value.startsWith(prefix), always: () => true, cancelled: () => false});
  // The desktop checks, and the input check they wait on, also run on pull
  // requests: only when the pull request changes the desktop program.
  const onPullRequests = ['changed-inputs', 'desktop-checks'].includes(job);
  if (job === 'desktop-checks') {
    assert.equal(pullRequest('contributor', 'fix/example', 'archestra-ai/archestra', 'false'), false, job);
  }
  for (const [login, ref, headRepo, expected] of [
    ['archestra-automation-prs[bot]', 'backport/release-1.3/pr-42', 'archestra-ai/archestra', false],
    ['archestra-automation-prs[bot]', 'release-please--branches--main', 'archestra-ai/archestra', false],
    // A release PR carries version bumps only; the queue validates it like any other.
    ['archestra-releaser[bot]', 'release-please--branches--main', 'archestra-ai/archestra', false],
    ['archestra-releaser[bot]', 'release-please--branches--main--components--platform', 'archestra-ai/archestra', false],
    ['contributor', 'fix/example', 'archestra-ai/archestra', false],
    ['openappa-archestra-updater[bot]', 'chore/openappa-v1.2.4', 'archestra-ai/archestra', job === 'openappa-native-tests'],
    ['openappa-archestra-updater[bot]', 'chore/openappa-v1.2.4', 'contributor/fork', false],
    ['contributor', 'chore/openappa-v1.2.4', 'archestra-ai/archestra', false],
    ['openappa-archestra-updater[bot]', 'other/change', 'archestra-ai/archestra', false],
  ]) {
    assert.equal(pullRequest(login, ref, headRepo), onPullRequests || expected, job);
  }
  // Queue jobs additionally wait on the input check reporting a change for
  // their family. Job ids contain hyphens, so rewrite needs.<id> as an index.
  const mergeGroupCondition = condition.replace(/needs\.([\w-]+)/g, "needs['$1']");
  const evaluate = (inputs) => vm.runInNewContext(mergeGroupCondition, {
    github: {event_name: 'merge_group'}, always: () => true, cancelled: () => false,
    needs: {'changed-inputs': inputs},
  });
  const changed = {result: 'success', outputs: {backend: 'true', frontend: 'true', platform_rust: 'true', ai_labs: 'true', desktop: 'true'}};
  const unchanged = {result: 'success', outputs: {backend: 'false', frontend: 'false', platform_rust: 'false', ai_labs: 'false', desktop: 'false'}};
  assert.equal(evaluate(changed), true, job);
  if (mergeGroupCondition.includes("needs['changed-inputs']")) {
    assert.equal(evaluate(unchanged), false, `${job} skips without its inputs`);
    for (const result of ['failure', 'cancelled', 'skipped']) {
      // Shards skip on a failed classification; their gate turns it red.
      const expected = !['backend-test-dependencies', 'backend-unit-tests', 'backend-connect-setup-tests'].includes(job);
      assert.equal(evaluate({result, outputs: {}}), expected, `${job} with ${result} classification`);
    }
  }
}
"""
        subprocess.run(["node", "-e", program, json.dumps(conditions)], check=True)

    def test_reviewer_assignment_skips_ci_bot_on_scheduled_and_manual_runs(self):
        workflow = Path(__file__).parents[1] / "workflows/random-issue-pr-assignee.yml"
        source = workflow.read_text()
        job = source.split("  request-recent-pr-reviewers:\n", 1)[1]
        condition = re.search(r"^    if: (.*)$", job, re.MULTILINE).group(1)
        script = textwrap.dedent(job.split("          script: |\n", 1)[1])
        env = dict(re.findall(r"^  ([A-Z_]+): '(.*)'$", source, re.MULTILINE))
        program = r"""
const vm = require('node:vm');
const assert = require('node:assert/strict');
const {condition, script, env} = JSON.parse(process.argv[1]);
const owners = JSON.parse(env.ASSIGNEE_LOGINS);
const coreTeam = JSON.parse(env.CORE_TEAM_LOGINS);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
function pr(number, login, ref, extra = {}) {
  return {number, user: {login, name: 'archestra-automation-prs (bot)'}, draft: false,
    updated_at: new Date().toISOString(), requested_reviewers: [],
    head: {ref, repo: {full_name: 'archestra-ai/archestra'}}, ...extra};
}
(async () => {
  for (const eventName of ['schedule', 'workflow_dispatch', 'issues', 'pull_request', 'push']) {
    const enabled = vm.runInNewContext(condition, {github: {event_name: eventName}});
    assert.equal(enabled, ['schedule', 'workflow_dispatch'].includes(eventName), eventName);
    if (!enabled) continue;

    // Neither the triggering actor nor a display name determines the PR author.
    for (const actor of ['maintainer', 'archestra-automation-prs[bot]']) {
      const prs = [
        pr(1, 'archestra-automation-prs[bot]', 'backport/release-1.4/pr-42', {base: {ref: 'release/1.4'}}),
        pr(2, 'archestra-releaser[bot]', 'release-please--branches--main'),
        pr(3, 'archestra-automation-prs[bot]', 'other/change'),
        pr(4, 'contributor', 'fix/example'),
        pr(5, 'contributor', 'backport/manual', {base: {ref: 'release/1.4'}}),
        pr(6, 'archestra-task-envs[bot]', 'task/example'),
        pr(7, 'unrelated[bot]', 'backport/other'),
        pr(8, 'contributor', 'fork/change', {head: {ref: 'fork/change', repo: {full_name: 'contributor/fork'}}}),
        pr(9, coreTeam[0], 'team/change'),
        pr(10, 'contributor', 'draft/change', {draft: true}),
        pr(11, 'contributor', 'assigned/change', {requested_reviewers: [{login: owners[0]}]}),
        pr(12, 'contributor', 'reviewed/change'),
        pr(13, 'archestra-automation-prs', 'fix/lookalike'),
      ];
      const requests = [];
      const pulls = {list: 'list', listReviews: 'listReviews',
        requestReviewers: async (request) => requests.push(request)};
      const github = {rest: {pulls}, paginate: {iterator: async function* (method, params) {
        assert.equal(params.owner, 'archestra-ai');
        assert.equal(params.repo, 'archestra');
        if (method === pulls.list) yield {data: prs};
        else if (method === pulls.listReviews) {
          yield {data: params.pull_number === 12 ? [{user: {login: owners[0]}}] : []};
        } else assert.fail(`Unexpected API: ${method}`);
      }}};
      const context = {eventName, actor, repo: {owner: 'archestra-ai', repo: 'archestra'}};
      await new AsyncFunction('github', 'context', 'process', 'console', script)(
        github, context, {env}, {log() {}, error(message) {assert.fail(message);}});
      assert.deepEqual(requests.map((request) => request.pull_number), [4, 5, 7, 13], `${eventName}: ${actor}`);
      for (const request of requests) {
        assert.equal(request.reviewers.length, 1);
        assert.ok(owners.includes(request.reviewers[0]));
      }
    }
  }
})().catch((error) => {console.error(error); process.exitCode = 1;});
"""
        subprocess.run(["node", "-e", program, json.dumps({
            "condition": condition, "script": script, "env": env,
        })], check=True)


if __name__ == "__main__":
    unittest.main()
