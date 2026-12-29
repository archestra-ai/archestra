"""Run the workflows' real required-gate shell programs over failure results."""

import os
from pathlib import Path
import re
import subprocess
import unittest


WORKFLOWS = Path(__file__).parent.parent / "workflows"


def gate_script(workflow, job):
    source = (WORKFLOWS / workflow).read_text()
    section = re.search(
        rf"^  {re.escape(job)}:\n(.*?)(?=^  [\w-]+:|\Z)", source, re.M | re.S
    ).group(1)
    lines = section.split("        run: |\n", 1)[1].splitlines()
    script = []
    for line in lines:
        if line and not line.startswith("          "):
            break
        script.append(line[10:])
    return "\n".join(script)


class RequiredResultTests(unittest.TestCase):
    def test_release_decision_must_be_consistent_before_running_ci_scripts(self):
        gate = gate_script("on-pull-requests.yml", "ci-script-tests")
        for result, platform, desktop, accepted in (
            ("success", "true", "true", True), ("success", "false", "true", True),
            ("success", "false", "false", True), ("success", "true", "false", False),
            ("success", "", "", False), ("failure", "false", "false", False),
            ("cancelled", "false", "false", False),
        ):
            for security in ("true", "false", "", "unknown"):
                with self.subTest(result=result, platform=platform, desktop=desktop, security=security):
                    run = subprocess.run(["bash", "-e", "-c", gate], capture_output=True, env=os.environ | {
                        "RESULT": result, "PLATFORM": platform, "DESKTOP": desktop, "CI_SECURITY": security})
                    self.assertEqual(run.returncode == 0, accepted and security in ("true", "false"))

    def backend(self, **overrides):
        return subprocess.run(
            ["bash", "-e", "-c", gate_script("on-pull-requests.yml", "backend-unit-tests-gate")],
            env=os.environ | {
                "INPUTS_RESULT": "success", "PLATFORM": "true", "SCOPE": "full",
                "DEPENDENCIES_RESULT": "success", "SHARDS_RESULT": "success",
                "LIMITS_RESULT": "success", "CONNECT_SETUP_RESULT": "success",
            } | overrides,
            capture_output=True, text=True,
        )

    def test_backend_requires_successful_preparation_and_every_shard(self):
        self.assertEqual(self.backend().returncode, 0)
        for variable in ("INPUTS_RESULT", "DEPENDENCIES_RESULT", "SHARDS_RESULT", "LIMITS_RESULT",
                         "CONNECT_SETUP_RESULT"):
            for result in ("failure", "cancelled", "skipped", ""):
                with self.subTest(variable=variable, result=result):
                    self.assertNotEqual(self.backend(**{variable: result}).returncode, 0)

    def test_backend_skip_requires_explicit_input_decision(self):
        skipped = {
            "PLATFORM": "false", "SCOPE": "skip", "DEPENDENCIES_RESULT": "skipped",
            "SHARDS_RESULT": "skipped", "LIMITS_RESULT": "skipped",
            "CONNECT_SETUP_RESULT": "skipped",
        }
        self.assertEqual(self.backend(**skipped).returncode, 0)
        # A usage-limits or connect setup job that ran and failed is not a skip.
        for variable in ("LIMITS_RESULT", "CONNECT_SETUP_RESULT"):
            with self.subTest(variable=variable):
                self.assertNotEqual(
                    self.backend(**skipped | {variable: "failure"}).returncode, 0
                )
        for result in ("failure", "cancelled", ""):
            with self.subTest(result=result):
                self.assertNotEqual(
                    self.backend(**skipped | {"INPUTS_RESULT": result}).returncode, 0
                )
        self.assertNotEqual(self.backend(**skipped | {"SCOPE": ""}).returncode, 0)
        self.assertNotEqual(self.backend(**skipped | {"PLATFORM": "true"}).returncode, 0)

    def test_ordinary_backend_groups_require_selection_and_tests_but_no_release_jobs(self):
        for scope in ("related", "full"):
            ordinary = {"PLATFORM": "false", "SCOPE": scope, "LIMITS_RESULT": "skipped",
                        "CONNECT_SETUP_RESULT": "skipped"}
            self.assertEqual(self.backend(**ordinary).returncode, 0)
            for variable in ("INPUTS_RESULT", "DEPENDENCIES_RESULT", "SHARDS_RESULT"):
                for result in ("failure", "cancelled", "skipped", ""):
                    with self.subTest(scope=scope, variable=variable, result=result):
                        self.assertNotEqual(self.backend(**ordinary, **{variable: result}).returncode, 0)
        for scope in ("related", "skip", "", "unknown"):
            self.assertNotEqual(self.backend(SCOPE=scope).returncode, 0)

    def desktop(self, **overrides):
        return subprocess.run(
            ["bash", "-e", "-c", gate_script("on-pull-requests.yml", "desktop-checks-gate")],
            env=os.environ | {
                "GITHUB_EVENT_NAME": "merge_group",
                "INPUTS_RESULT": "success", "RUN_CHECKS": "true", "RUN_STATIC": "false",
                "CHECKS_RESULT": "success", "CLEAN_IMAGE_RESULT": "success",
            } | overrides,
            capture_output=True, text=True,
        )

    def test_desktop_requires_every_system_and_the_clean_image(self):
        self.assertEqual(self.desktop().returncode, 0)
        # A Windows job that the merge of the group cancelled is not a pass.
        for variable in ("INPUTS_RESULT", "CHECKS_RESULT", "CLEAN_IMAGE_RESULT"):
            for result in ("failure", "cancelled", "skipped", ""):
                with self.subTest(variable=variable, result=result):
                    self.assertNotEqual(self.desktop(**{variable: result}).returncode, 0)

    def test_desktop_skip_requires_explicit_input_decision(self):
        skipped = {"RUN_CHECKS": "false", "CHECKS_RESULT": "skipped", "CLEAN_IMAGE_RESULT": "skipped"}
        self.assertEqual(self.desktop(**skipped).returncode, 0)
        for result in ("failure", "cancelled", ""):
            with self.subTest(result=result):
                self.assertNotEqual(
                    self.desktop(**skipped | {"INPUTS_RESULT": result}).returncode, 0
                )
        for variable in ("CHECKS_RESULT", "CLEAN_IMAGE_RESULT"):
            with self.subTest(variable=variable):
                self.assertNotEqual(
                    self.desktop(**skipped | {variable: "failure"}).returncode, 0
                )
        self.assertNotEqual(self.desktop(**skipped | {"RUN_CHECKS": ""}).returncode, 0)

    def test_desktop_lint_can_run_without_release_tests(self):
        static = {"RUN_CHECKS": "false", "RUN_STATIC": "true", "CLEAN_IMAGE_RESULT": "skipped"}
        self.assertEqual(self.desktop(**static).returncode, 0)
        for result in ("failure", "cancelled", "skipped", ""):
            self.assertNotEqual(self.desktop(**static, CHECKS_RESULT=result).returncode, 0)

    def test_desktop_pull_requests_require_the_tests_and_the_clean_image(self):
        pr = {"GITHUB_EVENT_NAME": "pull_request", "RUN_CHECKS": "false", "RUN_STATIC": "true"}
        self.assertEqual(self.desktop(**pr).returncode, 0)
        for variable in ("INPUTS_RESULT", "CHECKS_RESULT", "CLEAN_IMAGE_RESULT"):
            for result in ("failure", "cancelled", "skipped", ""):
                with self.subTest(variable=variable, result=result):
                    self.assertNotEqual(self.desktop(**pr | {variable: result}).returncode, 0)
        self.assertNotEqual(self.desktop(**pr | {"RUN_STATIC": ""}).returncode, 0)

    def frontend(self, **overrides):
        return subprocess.run(
            ["bash", "-e", "-c", gate_script("on-pull-requests.yml", "frontend-integration-tests-gate")],
            env=os.environ | {
                "INPUTS_RESULT": "success", "RUN_FRONTEND": "true", "TESTS_RESULT": "success",
            } | overrides,
            capture_output=True, text=True,
        )

    def test_frontend_requires_passing_tests_when_inputs_changed(self):
        self.assertEqual(self.frontend().returncode, 0)
        for result in ("failure", "cancelled", "skipped", ""):
            with self.subTest(result=result):
                self.assertNotEqual(self.frontend(TESTS_RESULT=result).returncode, 0)

    def test_frontend_skip_requires_explicit_input_decision(self):
        self.assertEqual(self.frontend(RUN_FRONTEND="false", TESTS_RESULT="skipped").returncode, 0)
        for result in ("failure", "cancelled", "skipped", ""):
            with self.subTest(result=result):
                self.assertNotEqual(self.frontend(
                    INPUTS_RESULT=result, RUN_FRONTEND="false", TESTS_RESULT="skipped",
                ).returncode, 0)
        self.assertNotEqual(self.frontend(RUN_FRONTEND="", TESTS_RESULT="skipped").returncode, 0)
        self.assertNotEqual(self.frontend(RUN_FRONTEND="false", TESTS_RESULT="failure").returncode, 0)

    def e2e(self, **overrides):
        return subprocess.run(
            ["bash", "-e", "-c", gate_script("platform-e2e-tests.yml", "platform-e2e-merge-reports")],
            env=os.environ | {
                "GITHUB_EVENT_NAME": "merge_group",
                "INPUT_RESULT": "success", "RUN_E2E": "true", "BUILD_RESULT": "success",
                "STAGING": "false", "STAGING_RESULT": "skipped",
                "K8S_RESULT": "success", "LITE_RESULT": "success",
                "QUICKSTART_RESULT": "success", "HIBERNATION_RESULT": "success",
                "MUSL_RESULT": "success",
            } | overrides,
            capture_output=True, text=True,
        )

    def test_requested_e2e_runs_require_every_applicable_leg(self):
        for event in ("schedule", "workflow_dispatch", "pull_request"):
            results = {"GITHUB_EVENT_NAME": event, "MUSL_RESULT": "skipped" if event == "pull_request" else "success"}
            with self.subTest(event=event):
                self.assertEqual(self.e2e(**results).returncode, 0)
                for key in ("BUILD_RESULT", "K8S_RESULT", "LITE_RESULT", "QUICKSTART_RESULT",
                            "HIBERNATION_RESULT", "MUSL_RESULT"):
                    for result in ("success", "skipped", "failure", "cancelled", ""):
                        if result != results.get(key, "success"):
                            self.assertNotEqual(self.e2e(**(results | {key: result})).returncode, 0)
                self.assertNotEqual(self.e2e(**results, RUN_E2E="false", BUILD_RESULT="skipped",
                                             K8S_RESULT="skipped", LITE_RESULT="skipped", QUICKSTART_RESULT="skipped",
                                             HIBERNATION_RESULT="skipped").returncode, 0)

    def test_staging_build_is_required_even_when_release_tests_are_skipped(self):
        skipped = {name: "skipped" for name in ("BUILD_RESULT", "K8S_RESULT", "LITE_RESULT", "QUICKSTART_RESULT",
                                                "HIBERNATION_RESULT", "MUSL_RESULT")}
        for settings in ({}, dict(skipped, RUN_E2E="false")):
            for staging in ("true", "false", ""):
                for result in ("success", "failure", "cancelled", "skipped", ""):
                    with self.subTest(staging=staging, result=result, settings=settings):
                        run = self.e2e(STAGING=staging, STAGING_RESULT=result, **settings)
                        self.assertEqual(run.returncode == 0, (staging, result) in
                                         (("true", "success"), ("false", "skipped")))

    def test_failed_build_cannot_pass_via_skipped_e2e_consumers(self):
        self.assertEqual(self.e2e().returncode, 0)
        self.assertNotEqual(self.e2e(
            K8S_RESULT="skipped", LITE_RESULT="skipped", QUICKSTART_RESULT="skipped",
        ).returncode, 0)
        for variable in ("INPUT_RESULT", "BUILD_RESULT", "K8S_RESULT", "LITE_RESULT", "QUICKSTART_RESULT",
                         "MUSL_RESULT", "HIBERNATION_RESULT"):
            for result in ("failure", "cancelled", "skipped", ""):
                with self.subTest(variable=variable, result=result):
                    self.assertNotEqual(self.e2e(**{variable: result}).returncode, 0)

    def test_e2e_skip_requires_successful_classification_and_skipped_dependencies(self):
        skip = dict(RUN_E2E="false", BUILD_RESULT="skipped", K8S_RESULT="skipped",
                    LITE_RESULT="skipped", QUICKSTART_RESULT="skipped", HIBERNATION_RESULT="skipped",
                    MUSL_RESULT="skipped")
        self.assertEqual(self.e2e(**skip).returncode, 0)
        for variable in ("INPUT_RESULT", "BUILD_RESULT", "K8S_RESULT", "LITE_RESULT", "QUICKSTART_RESULT",
                         "MUSL_RESULT", "HIBERNATION_RESULT"):
            for result in ("failure", "cancelled", ""):
                with self.subTest(variable=variable, result=result):
                    self.assertNotEqual(self.e2e(**(skip | {variable: result})).returncode, 0)
        self.assertNotEqual(self.e2e(RUN_E2E="").returncode, 0)

    def migrations(self, **overrides):
        return subprocess.run(
            ["bash", "-e", "-c", gate_script("database-migration-checks.yml", "gate")],
            env=os.environ | {
                "DETECT_RESULT": "success",
                "SHOULD_RUN": "true",
                "VALIDATE_RESULT": "success",
            } | overrides,
            capture_output=True, text=True,
        )

    def test_migrations_gate_requires_passing_validation_when_in_scope(self):
        self.assertEqual(self.migrations().returncode, 0)
        for result in ("failure", "cancelled", "skipped", ""):
            with self.subTest(result=result):
                self.assertNotEqual(self.migrations(VALIDATE_RESULT=result).returncode, 0)
        for result in ("failure", "cancelled", "skipped", ""):
            with self.subTest(detect_result=result):
                self.assertNotEqual(self.migrations(DETECT_RESULT=result).returncode, 0)

    def test_migrations_gate_skip_requires_explicit_clean_detection(self):
        self.assertEqual(
            self.migrations(SHOULD_RUN="false", VALIDATE_RESULT="skipped").returncode,
            0,
        )
        for result in ("failure", "cancelled", "skipped", ""):
            with self.subTest(detect_result=result):
                self.assertNotEqual(
                    self.migrations(
                        DETECT_RESULT=result,
                        SHOULD_RUN="false",
                        VALIDATE_RESULT="skipped",
                    ).returncode,
                    0,
                )
        self.assertNotEqual(
            self.migrations(SHOULD_RUN="", VALIDATE_RESULT="skipped").returncode,
            0,
        )
        self.assertNotEqual(
            self.migrations(SHOULD_RUN="false", VALIDATE_RESULT="failure").returncode,
            0,
        )


if __name__ == "__main__":
    unittest.main()
