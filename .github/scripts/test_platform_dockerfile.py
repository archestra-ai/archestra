"""The platform Dockerfile's two published images stay in step: the Kubernetes
image (unified-slim) is built on a different base than the runtime stage, so it
declares the runtime's environment again, and it has no shell to run scripts."""
import json
from pathlib import Path
import re
import tomllib
import unittest

ROOT = Path(__file__).resolve().parents[2]
DOCKERFILE = (ROOT / "platform/Dockerfile").read_text()


def stage(name):
    match = re.search(rf"^FROM \S+ AS {re.escape(name)}\n(.*?)(?=^FROM |\Z)", DOCKERFILE, re.M | re.S)
    return match.group(1)


def env(text):
    return re.findall(r"^ENV (\S+?)=(.*)$", text, re.M)


class PlatformDockerfileTests(unittest.TestCase):
    def test_the_kubernetes_image_declares_the_runtime_environment(self):
        self.assertEqual(env(stage("unified-slim")), env(stage("runtime")) + env(stage("unified")))

    def test_both_cargo_stages_include_every_workspace_member(self):
        # Cargo loads the whole workspace even when building a single package.
        manifest = ROOT / "platform/archestra-rs/Cargo.toml"
        members = tomllib.loads(manifest.read_text())["workspace"]["members"]
        deps = stage("rust-deps")
        placeholders = re.search(r"for crate in ([^;]+); do", deps).group(1).split()
        for member in members:
            with self.subTest(member=member):
                path = f"archestra-rs/{member}"
                self.assertIn(f"COPY {path}/Cargo.toml ", deps)
                self.assertIn(member, placeholders)
                self.assertIn(f"COPY {path} ./{path}\n", stage("builder-base"))

    def test_the_deployment_includes_every_backend_package_input(self):
        files = json.loads((ROOT / "platform/backend/package.json").read_text())["files"]
        for path in files:
            if path == "dist" or path.startswith("!"):
                continue
            self.assertIn(f"COPY backend/{path} ", stage("backend-deploy"))
        for name in ("unified", "unified-slim"):
            self.assertIn("--from=backend-builder /app/backend/dist /app/backend/dist", stage(name))
            self.assertIn("--from=previous-assets /assets/ /app/frontend/dist/assets/", stage(name))
            self.assertIn("ENV ARCHESTRA_VERSION=${VERSION}", stage(name))

    def test_only_the_current_frontend_occupies_the_last_staging_layer(self):
        instructions = [line for line in stage("unified-slim").splitlines() if line and not line.startswith("#")]
        self.assertEqual(instructions[-1], "COPY --link --from=frontend-builder /app/frontend/dist /app/frontend/dist")

    def test_the_kubernetes_image_runs_node_not_a_shell(self):
        slim = stage("unified-slim")
        self.assertIn('ENTRYPOINT ["node", "/app/entrypoint.mjs"]', slim)
        self.assertIn("USER 10001", slim)
        for instruction in re.findall(r"^(?:CMD|ENTRYPOINT|RUN|HEALTHCHECK) .*$", slim, re.M):
            self.assertNotRegex(instruction, r"\.sh\b|/bin/sh|wget|curl", instruction)
        self.assertNotRegex(slim, r"(?m)^RUN ")

    def test_both_bases_are_the_same_hardened_node_release(self):
        pins = dict((alias, ref) for ref, alias in re.findall(r"^FROM (\S+) AS (runtime|runtime-base-distroless)$", DOCKERFILE, re.M))
        release = lambda ref: re.match(r"^dhi\.io/node:([\d.]+-alpine[\d.]+)", ref).group(1)
        self.assertEqual(release(pins["runtime-base-distroless"]), release(pins["runtime"]))
        self.assertIn("-dev@sha256:", pins["runtime"])
        self.assertNotIn("-dev@", pins["runtime-base-distroless"])


if __name__ == "__main__":
    unittest.main()
