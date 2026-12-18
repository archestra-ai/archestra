/**
 * What the model catalog checks (check-*-catalog.ts) share: signing in from
 * GitHub Actions without a secret, and writing the report.
 */
import { appendFileSync, readFileSync } from "node:fs";

/**
 * A GitHub Actions OIDC token for `audience`, or undefined outside a job that
 * may request one (`permissions: id-token: write`). Clouds exchange it for
 * their own short-lived credentials.
 */
export async function githubOidcToken(
  audience: string,
): Promise<string | undefined> {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const token = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !token) return undefined;
  const request = new URL(url);
  request.searchParams.set("audience", audience);
  const response = await fetch(request, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    throw new Error(`GitHub refused an OIDC token (${response.status})`);
  }
  const { value } = (await response.json()) as { value?: string };
  if (!value) throw new Error("GitHub returned an empty OIDC token");
  return value;
}

/** Reads a saved catalog response, for a run without cloud credentials. */
export function readCatalogFile<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

/** Prints the report, adds it to the job summary, and exits 1 on drift. */
export function finishCatalogCheck(report: string, driftCount: number): never {
  process.stdout.write(report);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
  }
  process.exit(driftCount > 0 ? 1 : 0);
}

/** Exit code 2 means the catalog could not be read, not drift. */
export function failCatalogCheck(name: string, error: unknown): never {
  process.stderr.write(
    `${name} catalog check failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(2);
}

export function markdownTable(
  rows: { modelId: string; kind: string; detail: string }[],
): string[] {
  return [
    "| Model | Drift | Detail |",
    "| --- | --- | --- |",
    ...rows.map(
      ({ modelId, kind, detail }) => `| \`${modelId}\` | ${kind} | ${detail} |`,
    ),
  ];
}
