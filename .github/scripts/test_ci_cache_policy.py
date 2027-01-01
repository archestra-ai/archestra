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
        ["node", "-e", r"""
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
    def test_e2e_build_and_cache_reuse_leave_the_staging_mcp_tag_alone(self):
        workflow = (ROOT / ".github/workflows/platform-e2e-tests.yml").read_text()
        sha = "a" * 40
        image = re.search(r"^  MCP_SERVER_BASE_E2E_IMAGE: (.*)$", workflow, re.M).group(1).replace("${{ github.sha }}", sha)
        repo = "ghcr.io/archestra-ai/ci/mcp-server-base"
        self.assertEqual(image, f"{repo}:{sha}-e2e")
        reuse, build = workflow.split("      - name: Resolve MCP server base image reuse\n", 1)[1].split(
            "      - name: Build MCP server base image\n", 1)
        context = {"env": {"MCP_SERVER_BASE_E2E_IMAGE": image, "UNTRUSTED_PR": "false"}, "github": {"sha": sha}}
        target = evaluate(re.search(r"SHA_TAG: \$\{\{ (.*) \}\}", reuse).group(1), context)
        shell = "\n".join(line[10:] for line in reuse.split("        run: |\n", 1)[1].splitlines())
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory, "outputs")
            stub = 'docker() { if [ "$3" = create ]; then echo "$5 $6"; fi; }\n'
            result = subprocess.check_output(["bash", "-c", stub + shell], cwd=ROOT, text=True,
                                             env=os.environ | {"GITHUB_OUTPUT": str(output), "SHA_TAG": target})
            values = dict(line.split("=", 1) for line in output.read_text().splitlines())
            self.assertTrue(values["input_tag"].startswith(f"{repo}:input-"))
            self.assertIn(f"{image} {values['input_tag']}", result.splitlines())
        context["steps"] = {"mcp-base-reuse": {"outputs": values}}
        tags = re.search(r"tags: \$\{\{ (.*) \}\}", build).group(1)
        self.assertEqual(evaluate(tags, context), f"{image},{values['input_tag']}")
        context["env"]["UNTRUSTED_PR"] = "true"
        context["matrix"] = {"local-tag-prefix": "mcp-server-base"}
        self.assertEqual(evaluate(tags, context), f"mcp-server-base:{sha}")

    def test_queue_build_has_no_application_environment_or_upload_credentials(self):
        workflows = ROOT / ".github/workflows"
        slim = (workflows / "deploy-dev-platform-images.yml").read_text().split("  publish-dev-platform-slim-image:\n")[1]
        native = (workflows / "build-native-multi-arch-image.yml").read_text()
        environment = re.search(r"      environment: \$\{\{ (.*) \}\}", slim).group(1)
        forwarding = re.search(r"_AUTH_TOKEN: \$\{\{ (.*) \}\}", slim).group(1)
        build = re.search(r"-auth-token: \$\{\{ (.*) \}\}", native).group(1)
        token = re.search(r"secrets\.(\w+)", forwarding).group(1)
        for event, ref, expected in (("merge_group", "refs/heads/gh-readonly-queue/main/pr-1", False),
                                     ("merge_group", "refs/heads/main", False),
                                     ("workflow_dispatch", "refs/heads/main", True)):
            context = {"github": {"event_name": event, "ref": ref}, "secrets": {token: "present"}}
            self.assertEqual(evaluate(environment, context), "staging-build" if expected else "")
            for expression in (forwarding, build):
                self.assertEqual(evaluate(expression, context), "present" if expected else "")

    def test_staging_imports_only_pinned_layers_and_never_writes_the_release_cache(self):
        workflow = (ROOT / ".github/workflows/build-native-multi-arch-image.yml").read_text()
        step = workflow.split("      - name: Resolve build cache refs\n", 1)[1].split("      - name:", 1)[0]
        build, rebuild = (re.search(rf"{name}: \$\{{\{{ (.*) \}}\}}", step).group(1)
                          for name in ("STAGING_BUILD", "STAGING_REBUILD"))
        script = "\n".join(line[10:] for line in step.split("        run: |\n", 1)[1].splitlines())
        trusted = "registry.test/trusted/platform:buildcache-amd64"
        staging = "registry.test/ci/platform"
        digest = "sha256:" + "a" * 64
        for image, event, branch, source, reads, writes in (
            ("platform", "merge_group", "main", digest, False, False),
            ("platform-slim", "merge_group", "main", digest, True, True),
            ("platform-slim", "merge_group", "main", "latest", True, True),
            ("platform-slim", "merge_group", "release/1.5", digest, False, False),
            ("platform-slim", "pull_request", "main", digest, False, False),
            ("p4-shim", "merge_group", "main", digest, False, False),
            # A merge that skipped the queue is rebuilt on main.
            ("platform-slim", "push", "main", digest, True, False),
            ("platform-slim", "push", "main", "latest", True, False),
            ("platform-slim", "push", "release/1.5", digest, False, False),
            ("platform", "push", "main", digest, False, False),
        ):
            with self.subTest(image=image, event=event, branch=branch, source=source), tempfile.TemporaryDirectory() as tmp:
                output = Path(tmp) / "output"
                context = {"github": {"repository": "archestra-ai/archestra", "event_name": event, "ref": f"refs/heads/{branch}", "event": {"merge_group": {"base_ref": f"refs/heads/{branch}"}}},
                           "inputs": {"environment": "", "amd64_only": True, "push_image": True,
                                      "auth_provider": "ghcr", "image_name": image}}
                staging_build, staging_rebuild = evaluate(build, context), evaluate(rebuild, context)
                self.assertIs(staging_build, writes)
                self.assertIs(staging_build or staging_rebuild, reads)
                subprocess.run(["bash", "-e", "-c", script], check=True, env=os.environ | {
                    "GITHUB_OUTPUT": str(output), "USE_REGISTRY_CACHE": "true", "CAN_EXPORT_CACHE": "false",
                    "CACHE_REF": trusted, "STAGING_BUILD": str(staging_build).lower(),
                    "STAGING_REBUILD": str(staging_rebuild).lower(), "STAGING_CACHE": staging,
                    "PREVIOUS_CACHE": source,
                })
                refs = output.read_text()
                self.assertIn(f"type=registry,ref={trusted}", refs)
                self.assertEqual(f"type=registry,ref={staging}@{digest}" in refs, reads and source == digest)
                self.assertNotIn("latest", refs)
                if writes:
                    self.assertRegex(refs, rf"cache-to=type=registry,ref={staging}:staging-cache-[0-9a-f]{{32}},mode=max,ignore-error=true")
                else:
                    self.assertNotIn("cache-to=type=", refs)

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
                    refs = output.read_text()
                    values = dict(line.split("=", 1) for line in refs.splitlines() if line.startswith("cache-to="))
                    self.assertEqual("type=registry,ref=registry.test/platform:buildcache-amd64\n" in refs, provider != "dockerhub")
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
        self.assertEqual(workflow.count("type=registry,ref=${{ steps.platform-cache.outputs.ref }}\n"), 3)
        self.assertEqual(workflow.count(
            "cache-to: type=registry,ref=${{ steps.platform-cache.outputs.ref }},mode=${{ steps.platform-cache.outputs.mode }},ignore-error=true\n"), 1)
        # The cache lives under the ci-build-cache action's prefix.
        self.assertIn("IMAGE_REPO: ${{ steps.build-cache.outputs.prefix }}/${{ env.PLATFORM_IMAGE_NAME }}\n", step)
        self.assertNotIn("env.PLATFORM_IMAGE_NAME }}:buildcache\n", workflow)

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


class DesktopCacheTests(unittest.TestCase):
    """warm-desktop-check-caches.yml saves the cache that Desktop Checks restore."""

    @staticmethod
    def setup_step(source):
        step = source.split("        uses: $/.github/actions/setup-rust-build\n", 1)[1]
        return dict(re.findall(r"^          ([a-z-]+): (.+)$", step.split("\n\n", 1)[0], re.M))

    def test_the_warm_job_and_the_checks_share_runners_key_and_toolchain_order(self):
        warm = (ROOT / ".github/workflows/warm-desktop-check-caches.yml").read_text()
        checks = (ROOT / ".github/workflows/on-pull-requests.yml").read_text()
        checks = checks.split("\n  desktop-checks:\n", 1)[1].split("\n  desktop-clean-image:", 1)[0]
        self.assertEqual(self.setup_step(warm), self.setup_step(checks))
        self.assertEqual(self.setup_step(warm)["shared-key"], "desktop-checks")
        matrix = "        os: [macos-latest, ubuntu-latest, windows-latest]\n"
        self.assertIn(matrix, warm)
        self.assertIn(matrix, checks)
        # The environment goes into the cache key.
        self.assertIn('      AWS_LC_SYS_PREBUILT_NASM: "1"\n', warm)
        self.assertIn('      AWS_LC_SYS_PREBUILT_NASM: "1"\n', checks)

    def test_an_exact_hit_compiles_nothing(self):
        warm = (ROOT / ".github/workflows/warm-desktop-check-caches.yml").read_text()
        step = warm.split("      - name: Warm check and test dependencies\n", 1)[1]
        self.assertIn("        if: steps.cargo-cache.outputs.cache-hit != 'true'\n", step)


if __name__ == "__main__":
    unittest.main()
