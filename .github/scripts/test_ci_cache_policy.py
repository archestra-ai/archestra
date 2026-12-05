"""Exercise cache publication and cold-cache compilation decisions from CI."""

import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]


def evaluate(expression, context):
    # These workflow predicates use the JS-compatible boolean/comparison
    # subset of Actions expressions, plus its format function.
    expression = re.sub(r"\.([A-Za-z_][A-Za-z0-9_-]*-[A-Za-z0-9_-]+)", r"['\1']", expression)
    result = subprocess.run(
        ["node", "-e", """
const vm = require('node:vm');
const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
input.context.format = (template, ...values) => template.replace(/\{(\d+)\}/g, (_, index) => values[index]);
input.context.startsWith = (value, prefix) => String(value).startsWith(prefix);
process.stdout.write(JSON.stringify(vm.runInNewContext(input.expression, input.context)));
"""],
        input=json.dumps({"expression": expression, "context": context}),
        text=True, capture_output=True, check=True,
    )
    return json.loads(result.stdout)


class CachePolicyTests(unittest.TestCase):
    def test_dockerhub_has_no_cache_reads_or_writes(self):
        workflow = (ROOT / ".github/workflows/build-native-multi-arch-image.yml").read_text()
        step = workflow.split("      - name: Resolve build cache refs\n", 1)[1].split("      - name:", 1)[0]
        env_block, run_block = step.split("        run: |\n", 1)
        expression = re.search(r"USE_REGISTRY_CACHE: \$\{\{ (.*) \}\}", env_block).group(1)
        script = "\n".join(line[10:] for line in run_block.splitlines())
        for provider in ("dockerhub", "ghcr", "none"):
            for export in ("true", "false"):
                with self.subTest(provider=provider, export=export), tempfile.TemporaryDirectory() as directory:
                    output = Path(directory) / "outputs"
                    enabled = evaluate(expression, {"inputs": {"auth_provider": provider}})
                    subprocess.run(["bash", "-e", "-c", script], check=True, env=os.environ | {
                        "GITHUB_OUTPUT": str(output), "USE_REGISTRY_CACHE": str(enabled).lower(),
                        "CAN_EXPORT_CACHE": export, "CACHE_COMPRESSION": "zstd",
                        "CACHE_REF": "registry.test/platform:buildcache-amd64",
                    })
                    values = dict(line.split("=", 1) for line in output.read_text().splitlines())
                    self.assertEqual(bool(values["cache-from"]), provider != "dockerhub")
                    self.assertEqual(bool(values["cache-to"]), provider != "dockerhub" and export == "true")

    def test_only_main_and_release_branches_write_the_registry_cache(self):
        # The merge queue's release builds read this cache.
        workflow = (ROOT / ".github/workflows/build-native-multi-arch-image.yml").read_text()
        step = workflow.split("      - name: Resolve build cache refs\n", 1)[1].split("        run: |\n", 1)[0]
        expression = re.search(r"CAN_EXPORT_CACHE: \$\{\{ (.*) \}\}", step).group(1)
        for ref, expected in (("refs/heads/main", True), ("refs/heads/release/1.5", True),
                              ("refs/heads/feature/cache", False), ("refs/pull/7/merge", False),
                              ("refs/heads/gh-readonly-queue/main/pr-7-abc", False)):
            with self.subTest(ref=ref):
                context = {"github": {"ref": ref},
                           "inputs": {"push_image": True, "auth_provider": "ghcr", "cache_image_name": ""}}
                self.assertIs(evaluate(expression, context), expected)
        self.assertIs(evaluate(expression, {"github": {"ref": "refs/heads/main"},
                                            "inputs": {"push_image": False, "auth_provider": "ghcr",
                                                       "cache_image_name": ""}}), False)
        # A build that reads another image's cache leaves that cache to its owner.
        self.assertIs(evaluate(expression, {"github": {"ref": "refs/heads/main"},
                                            "inputs": {"push_image": True, "auth_provider": "ghcr",
                                                       "cache_image_name": "platform"}}), False)

    def test_each_release_line_keeps_its_own_platform_e2e_cache(self):
        workflow = (ROOT / ".github/workflows/platform-e2e-tests.yml").read_text()
        step = workflow.split("      - name: Resolve platform build cache\n", 1)[1].split("\n\n", 1)[0]
        script = "\n".join(line[10:] for line in step.split("        run: |\n", 1)[1].splitlines())
        main, line = ("registry.test/platform:buildcache", "min"), ("registry.test/platform:buildcache-release-1.4", "max")
        for base_ref, expected in (("refs/heads/main", main), ("main", main), ("feature/cache", main),
                                   ("refs/heads/release/1.4", line), ("release/1.4", line),
                                   ("release/1.4/extra", main), ("release/1.4:evil", main),
                                   ("backport/release-1.4/pr-7", main)):
            with self.subTest(base_ref=base_ref), tempfile.TemporaryDirectory() as directory:
                output = Path(directory) / "outputs"
                subprocess.run(["bash", "-e", "-c", script], check=True, env=os.environ | {
                    "GITHUB_OUTPUT": str(output), "BASE_REF": base_ref, "IMAGE_REPO": "registry.test/platform"})
                values = dict(row.split("=", 1) for row in output.read_text().splitlines())
                self.assertEqual((values["ref"], values["mode"]), expected)
        # Every platform build reads the resolved cache, and one build writes it.
        # The write ignores errors: the registry token can expire before a
        # long build exports.
        self.assertEqual(workflow.count("type=registry,ref=${{ steps.platform-cache.outputs.ref }}\n"), 4)
        slim = workflow.split("      - name: Build slim Platform image (K8s jobs) and push\n", 1)[1].split("      - name:", 1)[0]
        cache_to = re.search(r"^          cache-to: \$\{\{ (.*) \}\}$", slim, re.M).group(1)
        outputs = {"platform-cache": {"outputs": {"ref": "registry.test/platform:buildcache", "mode": "min"}}}
        self.assertEqual(
            evaluate(cache_to, {"steps": outputs | {"deps-cache": {"outputs": {"cache-to": ""}}}}),
            "type=registry,ref=registry.test/platform:buildcache,mode=min,ignore-error=true")
        # The cache lives under the ci-build-cache action's prefix.
        self.assertIn("IMAGE_REPO: ${{ steps.build-cache.outputs.prefix }}/${{ env.PLATFORM_IMAGE_NAME }}\n", step)
        self.assertNotIn("env.PLATFORM_IMAGE_NAME }}:buildcache\n", workflow)

    def test_first_build_with_new_dependencies_exports_them_once(self):
        workflow = (ROOT / ".github/workflows/platform-e2e-tests.yml").read_text()
        step = workflow.split("      - name: Resolve platform dependency cache\n", 1)[1].split("\n\n", 1)[0]
        # Main only: a release line's cache is already mode=max.
        self.assertIn("steps.platform-cache.outputs.mode == 'min'", step)
        self.assertIn("IMAGE_REPO: ${{ steps.build-cache.outputs.prefix }}/${{ env.PLATFORM_IMAGE_NAME }}\n", step)
        script = "\n".join(line[10:] for line in step.split("        run: |\n", 1)[1].splitlines())
        build = workflow.split("      - name: Build platform dependency layers and export their cache\n", 1)[1].split("      - name:", 1)[0]
        slim = workflow.split("      - name: Build slim Platform image (K8s jobs) and push\n", 1)[1].split("      - name:", 1)[0]
        runs = re.search(r"^        if: \$\{\{ (.*) \}\}$", build, re.M).group(1)
        self.assertIn("cache-to: ${{ steps.deps-cache.outputs.cache-to }}\n", build)
        self.assertIn("            ${{ steps.deps-cache.outputs.cache-from }}\n", slim)
        setup_builder = re.search(r"^          setup-builder: \$\{\{ (.*) \}\}$", slim, re.M).group(1)
        cache_to = re.search(r"^          cache-to: \$\{\{ (.*) \}\}$", slim, re.M).group(1)
        for cached in (True, False):
            with self.subTest(cached=cached), tempfile.TemporaryDirectory() as directory:
                directory = Path(directory)
                (directory / ".github/scripts").mkdir(parents=True)
                (directory / ".github/scripts/e2e-image-input-hash.sh").write_text("echo abc123\n")
                docker = directory / "docker"
                docker.write_text(f"#!/bin/bash\nexit {0 if cached else 1}\n")
                docker.chmod(0o755)
                output = directory / "outputs"
                subprocess.run(["bash", "-e", "-c", script], check=True, cwd=directory, capture_output=True,
                               env=os.environ | {"PATH": f"{directory}:{os.environ['PATH']}",
                                                 "GITHUB_OUTPUT": str(output), "IMAGE_REPO": "registry.test/platform"})
                values = dict(row.split("=", 1) for row in output.read_text().splitlines())
                ref = "registry.test/platform:buildcache-deps-abc123"
                self.assertEqual(values["cache-from"], f"type=registry,ref={ref}")
                self.assertEqual(values.get("cache-to", ""),
                                 "" if cached else f"type=registry,ref={ref},mode=max,ignore-error=true")
                steps = {"deps-cache": {"outputs": {"cache-to": values.get("cache-to", "")}},
                         "platform-cache": {"outputs": {"ref": "registry.test/platform:buildcache", "mode": "min"}}}
                # Only one build of a job exports a cache, and it is the first on its builder.
                self.assertIs(bool(evaluate(runs, {"steps": steps})), not cached)
                self.assertEqual(evaluate(setup_builder, {"steps": steps}), "true" if cached else "false")
                self.assertEqual(bool(evaluate(cache_to, {"steps": steps})), cached)
        # The image build after the dependency build still reads the registry caches.
        self.assertIn('          import-cache-on-reused-builder: "true"\n', slim)
        action = (ROOT / ".github/actions/build-docker-image/action.yml").read_text()
        reuse = re.search(r"^        REUSE_BUILDER: \$\{\{ (.*) \}\}$", action, re.M).group(1)
        for setup, imports, skipped in (("true", "false", False), ("false", "false", True), ("false", "true", False)):
            with self.subTest(setup=setup, imports=imports):
                self.assertIs(evaluate(reuse, {"inputs": {"setup-builder": setup,
                                                          "import-cache-on-reused-builder": imports}}), skipped)

    def test_reused_builder_skips_the_registry_cache_import(self):
        action = (ROOT / ".github/actions/build-docker-image/action.yml").read_text()
        step = action.split("    - name: Build Docker image\n", 1)[1]
        env_block, run_block = step.split("      run: |\n", 1)
        names = re.findall(r"^        ([A-Z_]+): ", env_block, re.M)
        script = "\n".join(line[8:] for line in run_block.splitlines())
        for reuse in ("false", "true"):
            for cache_to in ("type=registry,ref=registry.test/platform:buildcache,mode=min", ""):
                with self.subTest(reuse=reuse, cache_to=cache_to), tempfile.TemporaryDirectory() as directory:
                    directory = Path(directory)
                    calls = directory / "calls"
                    docker = directory / "docker"
                    docker.write_text('#!/bin/bash\nprintf "%s\\n" "$@" >> "$ARCHESTRA_TEST_DOCKER_CALLS"\n')
                    docker.chmod(0o755)
                    result = subprocess.run(
                        ["bash", "-e", "-c", script], text=True, capture_output=True,
                        env=os.environ | dict.fromkeys(names, "") | {
                            "PATH": f"{directory}:{os.environ['PATH']}",
                            "RUNNER_TEMP": str(directory), "GITHUB_OUTPUT": str(directory / "output"),
                            "ARCHESTRA_TEST_DOCKER_CALLS": str(calls),
                            "INPUT_CONTEXT": "platform", "INPUT_PUSH": "true",
                            "INPUT_CACHE_TO": cache_to, "REUSE_BUILDER": reuse,
                            "INPUT_CACHE_FROM": "type=registry,ref=registry.test/platform:buildcache",
                        },
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    arguments = calls.read_text().splitlines()
                    self.assertEqual(arguments[:2], ["buildx", "build"])
                    self.assertEqual("--cache-from" in arguments, reuse != "true")
                    self.assertEqual("--cache-to" in arguments, bool(cache_to))
                    if cache_to:
                        self.assertEqual(arguments[arguments.index("--cache-to") + 1], cache_to)

    def test_only_trusted_default_branch_publishers_can_save_rust_caches(self):
        action = (ROOT / ".github/actions/setup-rust-build/action.yml").read_text()
        expression = re.search(r"^        save-if: \$\{\{ (.*) \}\}$", action, re.M).group(1)
        for event in ("push", "schedule", "workflow_dispatch", "merge_group",
                      "pull_request", "pull_request_target", "workflow_run"):
            for ref in ("refs/heads/main", "refs/heads/feature", "refs/pull/1/merge",
                        "refs/heads/gh-readonly-queue/main/pr-1", "refs/tags/v1"):
                for enabled in ("true", "false"):
                    with self.subTest(event=event, ref=ref, enabled=enabled):
                        allowed = evaluate(expression, {
                            "inputs": {"save-if": enabled},
                            "github": {
                                "ref": ref, "event_name": event,
                                "event": {"repository": {"default_branch": "main"}},
                            },
                        })
                        self.assertEqual(allowed, enabled == "true" and
                                         ref == "refs/heads/main" and
                                         event in ("push", "schedule", "workflow_dispatch"))
        self.assertTrue(evaluate(expression, {
            "inputs": {"save-if": "true"},
            "github": {"ref": "refs/heads/trunk", "event_name": "push",
                       "event": {"repository": {"default_branch": "trunk"}}},
        }))

    def compile_dependencies(self, hit, fail=False):
        source = (ROOT / ".github/workflows/warm-rust-check-caches.yml").read_text()
        section = source.split("      - name: Warm check and test dependencies\n", 1)[1]
        section = section.split("      - name:", 1)[0]
        condition = re.search(r"^        if: (.*)$", section, re.M).group(1)
        # A dot in an Actions step id denotes property access; these ids have
        # hyphens, which the expression language also permits in identifiers.
        condition = condition.replace("steps.cargo-cache", "steps['cargo-cache']")
        if not evaluate(condition, {"steps": {"cargo-cache": {"outputs": {"cache-hit": hit}}}}):
            return None, []
        script = "\n".join(line[10:] for line in section.split("        run: |\n", 1)[1].splitlines())
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            calls = directory / "calls"
            cargo = directory / "cargo"
            cargo.write_text(
                '#!/bin/bash\nprintf "%s\\n" "$*" >> "$ARCHESTRA_TEST_CARGO_CALLS"\n'
                'if [ "$ARCHESTRA_TEST_CARGO_FAIL" = true ]; then exit 23; fi\n'
            )
            cargo.chmod(0o755)
            result = subprocess.run(
                ["bash", "-eo", "pipefail", "-c", script],
                env=os.environ | {
                    "PATH": f"{directory}:{os.environ['PATH']}",
                    "ARCHESTRA_TEST_CARGO_CALLS": str(calls),
                    "ARCHESTRA_TEST_CARGO_FAIL": str(fail).lower(),
                },
                capture_output=True, text=True,
            )
            return result.returncode, calls.read_text().splitlines() if calls.exists() else []

    def test_exact_hit_does_not_allocate_compilation_work(self):
        self.assertEqual(self.compile_dependencies("true"), (None, []))

    def test_misses_compile_dependencies_without_executing_test_suites(self):
        for hit in ("false", ""):
            with self.subTest(hit=hit):
                status, calls = self.compile_dependencies(hit)
                self.assertEqual(status, 0)
                self.assertEqual(calls, [
                    "check --workspace --all-targets --locked",
                    "test --workspace --locked --no-run",
                ])

    def test_failed_check_does_not_continue_warming(self):
        status, calls = self.compile_dependencies("false", fail=True)
        self.assertNotEqual(status, 0)
        self.assertEqual(len(calls), 1)


if __name__ == "__main__":
    unittest.main()
