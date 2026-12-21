import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import { renderSetupScript } from "./index";

const execFileAsync = promisify(execFile);

describe("bash marketplace credential redaction", () => {
  test.each([
    {
      url: "https://token:archestra_mkt_fixture@example.test/skills/marketplace.git",
      masked: "https://***@example.test/skills/marketplace.git",
      secret: "archestra_mkt_fixture",
    },
    {
      url: "https://example.test/skills/m/c/archestra_mkt_fixture-_x/marketplace.git",
      masked:
        "https://example.test/skills/m/c/archestra_mkt_***/marketplace.git",
      secret: "archestra_mkt_fixture",
    },
    {
      url: "https://example.test/skills/m/archestra_skl_fixture_secret/repo.git",
      masked: "https://example.test/skills/m/archestra_skl_***/repo.git",
      secret: "archestra_skl_fixture_secret",
    },
  ])(
    "cli_redacted masks git errors and keeps their exit status for $url",
    async ({ url, masked, secret }) => {
      const setup = renderSetupScript({
        clientId: "codex",
        platform: "macos",
        appName: "Archestra",
        mcp: null,
        proxy: null,
        skills: null,
      });
      const helper = setup
        .split("\n")
        .find((line) => line.startsWith("cli_redacted() {"));
      expect(helper).toBeDefined();
      const result = await execFileAsync(
        "bash",
        [
          "-c",
          `set -o pipefail
${helper}
cli_redacted sh -c 'echo "fatal: repository '"'"'$ARCHESTRA_TEST_CLONE_URL/'"'"' not found" >&2; exit 19'
echo "status=$?"`,
        ],
        { env: { ...process.env, ARCHESTRA_TEST_CLONE_URL: url } },
      );
      const output = result.stdout + result.stderr;
      expect(output).toContain(masked);
      expect(output).not.toContain(secret);
      expect(output).toContain("status=19");
    },
  );
});
