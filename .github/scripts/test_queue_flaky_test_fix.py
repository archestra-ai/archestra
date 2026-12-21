"""Check which CI Fixer flaky-test pull requests queue-flaky-test-fix.py puts in the merge queue."""

import importlib.util
import unittest
from pathlib import Path

SPEC = importlib.util.spec_from_file_location("guard", Path(__file__).with_name("queue-flaky-test-fix.py"))
guard = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(guard)

REPO = {"full_name": "archestra-ai/archestra"}


def pull(**overrides):
    value = {"user": {"login": guard.AUTHOR}, "draft": False,
             "head": {"ref": "automation/ci-fixer/flaky-test-0123456789", "repo": REPO, "sha": "b" * 40},
             "base": {"ref": "main", "repo": REPO}}
    value.update(overrides)
    return value


def changed(path, patch="@@ -1 +1 @@\n-  expect(a).toBe(1);\n+  await expect.poll(() => a).toBe(1);", **extra):
    return {"filename": path, "status": "modified", "changes": 2, "patch": patch, **extra}


class Problem(unittest.TestCase):
    def test_a_test_only_fix_queues_itself(self):
        for path in ("platform/backend/src/knowledge-base/embedder-raw.test.ts",
                     "platform/frontend/src/app/chat/page.spec.tsx",
                     "platform/e2e-tests/tests/manifest.spec.ts",
                     "platform/e2e-tests/fixtures/seed.ts",
                     "platform/backend/src/test/db.ts",
                     "platform/archestra-cli/tests/integration/connect.rs",
                     "platform/archestra-cli/src/sessions/tests.rs",
                     "ai-labs/runner/src/guardrails_native_tests.rs",
                     "platform/backend/src/services/__tests__/helper.ts"):
            with self.subTest(path):
                self.assertIsNone(guard.problem(pull(), [changed(path)]))

    def test_production_dependency_and_config_files_wait(self):
        for path in ("platform/backend/src/knowledge-base/embedder-raw.ts",
                     "platform/e2e-tests/package.json",
                     "platform/e2e-tests/playwright.config.ts",
                     "platform/backend/vitest.config.ts",
                     "platform/pnpm-lock.yaml",
                     "platform/archestra-cli/tests/Cargo.toml",
                     ".github/scripts/test_x.py",
                     "docs/pages/tests/page.md",
                     "platform/e2e-tests/tests/run.sh",
                     "platform/e2e-tests/fixtures/values.yaml"):
            with self.subTest(path):
                self.assertIn("is not a test file", guard.problem(pull(), [changed(path)]))

    def test_a_removed_or_renamed_away_file_waits(self):
        removed = changed("platform/backend/src/a.test.ts", status="removed")
        self.assertIn("it removes", guard.problem(pull(), [removed]))
        renamed = changed("platform/backend/src/a.test.ts", status="renamed", previous_filename="platform/backend/src/a.ts")
        self.assertIn("`platform/backend/src/a.ts` is not a test file", guard.problem(pull(), [renamed]))

    def test_skipping_focusing_or_retrying_waits(self):
        for line in ("it.skip('x', () => {})", "test.only('x', async () => {})", "describe.skipIf(ci)('x', () => {})",
                     "test.fixme('x')", "xit('x', () => {})", "test.fail()", "#[ignore]",
                     "@pytest.mark.skip", "it('x', { retry: 3 }, () => {})", "test.describe.configure({ retries: 2 })"):
            with self.subTest(line):
                file = changed("platform/backend/src/a.test.ts", patch=f"@@ -1 +1 @@\n+{line}")
                self.assertIn("skips, focuses or retries", guard.problem(pull(), [file]))

    def test_removing_a_skip_is_fine(self):
        file = changed("platform/backend/src/a.test.ts", patch="@@ -1 +1 @@\n-it.skip('x', () => {})\n+it('x', () => {})")
        self.assertIsNone(guard.problem(pull(), [file]))

    def test_a_file_without_a_diff_waits(self):
        file = changed("platform/backend/src/a.test.ts")
        del file["patch"]
        self.assertIn("no diff", guard.problem(pull(), [file]))

    def test_only_the_agents_own_ready_pull_request_into_main(self):
        file = [changed("platform/backend/src/a.test.ts")]
        self.assertIn("not the CI Fixer agent", guard.problem(pull(user={"login": "someone"}), file))
        self.assertIn("not a flaky-test fix", guard.problem(
            pull(head={"ref": "automation/ci-fixer/nightly-e2e", "repo": REPO, "sha": "b" * 40}), file))
        self.assertIn("another repository", guard.problem(
            pull(head={"ref": "automation/ci-fixer/flaky-test-0123456789", "repo": {"full_name": "fork/archestra"},
                       "sha": "b" * 40}), file))
        self.assertIn("targets release/1.5", guard.problem(pull(base={"ref": "release/1.5", "repo": REPO}), file))
        self.assertEqual(guard.problem(pull(draft=True), file), "it is a draft")
        self.assertEqual(guard.problem(pull(), []), "it changes no file")


if __name__ == "__main__":
    unittest.main()
