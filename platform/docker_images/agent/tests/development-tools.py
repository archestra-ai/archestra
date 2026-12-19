"""The shared base runs a project's native builds without root."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


def run(*command, **kwargs):
    return subprocess.run(command, check=True, capture_output=True, text=True, **kwargs).stdout


class DevelopmentToolsTest(unittest.TestCase):
    def test_c_toolchain_builds_native_code_against_openssl(self):
        flags = run("pkg-config", "--cflags", "--libs", "openssl").split()
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "probe.c"
            source.write_text(
                "#include <openssl/opensslv.h>\n#include <stdio.h>\n"
                "int main(void) { puts(OPENSSL_VERSION_TEXT); return 0; }\n"
            )
            binary = Path(directory) / "probe"
            run("cc", str(source), "-o", str(binary), *flags)
            self.assertTrue(run(str(binary)).startswith("OpenSSL 3"))

    def test_pnpm_runs_through_corepack_in_one_process(self):
        # Offline here: the default version is the one the image installed.
        with tempfile.TemporaryDirectory() as directory:
            manifest = Path(directory) / "package.json"
            manifest.write_text('{"name": "probe", "private": true}\n')
            self.assertEqual(run("pnpm", "--version", cwd=directory).strip(), "11.28.7")
            # Corepack writes no pin into a repository that has none.
            self.assertNotIn("packageManager", manifest.read_text())
            # A pinned version that is installed runs in the pnpm process
            # itself, which corepack started (it sets COREPACK_ROOT before it
            # loads pnpm): the only process between this test and the probe.
            manifest.write_text('{"name": "probe", "private": true, "packageManager": "pnpm@11.28.7"}\n')
            probe = (
                "const fs = require('fs'); let pid = process.ppid, between = 0;"
                " while (pid > 1 && pid !== Number(process.env.TEST_PID)) { between++;"
                " pid = Number(/PPid:\\s+(\\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))[1]); }"
                " console.log(between, process.env.COREPACK_ROOT ? 'corepack' : 'no-corepack');"
            )
            env = {key: value for key, value in os.environ.items() if key != "COREPACK_ROOT"}
            result = run("pnpm", "exec", "node", "-e", probe, cwd=directory,
                         env={**env, "TEST_PID": str(os.getpid())})
            self.assertEqual(result.strip(), "1 corepack")

    def test_launchers_describe_the_machine_after_the_agent_prompt(self):
        prompt = run("archestra-agent-instructions",
                     env={**os.environ, "ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT": "Review the release."})
        self.assertTrue(prompt.startswith("Review the release.\n\n# This machine"))
        alone = run("archestra-agent-instructions",
                    env={**os.environ, "ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT": ""})
        self.assertTrue(alone.startswith("# This machine"))


if __name__ == "__main__":
    unittest.main()
