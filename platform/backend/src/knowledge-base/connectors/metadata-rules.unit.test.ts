import { describe, expect, test } from "vitest";
import { MetadataRules } from "./metadata-rules";

const reservedKeys = ["repo"];

function resolve(rulesYaml: string, path: string, content = "") {
  return MetadataRules.parse(rulesYaml, { reservedKeys }).resolve({
    path,
    content,
  });
}

function globMatches(glob: string, path: string): boolean {
  const rules = JSON.stringify({
    rules: [{ paths: [glob], metadata: { matched: "yes" } }],
  });
  return resolve(rules, path).matched === "yes";
}

describe("path globs", () => {
  test.each([
    ["**", "README.md", true],
    ["**", "a/b/c.md", true],
    ["*.md", "README.md", true],
    ["*.md", "docs/README.md", false],
    ["**/*.md", "README.md", true],
    ["**/*.md", "docs/deep/guide.md", true],
    ["**/*.md", "docs/guide.mdx", false],
    ["charts/app/**", "charts/app/values.yaml", true],
    ["charts/app/**", "charts/app/templates/deploy.yaml", true],
    ["charts/app/**", "charts/application/values.yaml", false],
    ["charts/app/", "charts/app/values.yaml", true],
    ["/charts/app/**", "charts/app/values.yaml", true],
    ["./charts/app/**", "charts/app/values.yaml", true],
    ["charts/**/tests/**", "charts/app/tests/ci.yaml", true],
    ["charts/**/tests/**", "charts/tests/ci.yaml", true],
    ["charts/**/tests/**", "charts/app/sub/tests/a/b.yaml", true],
    ["charts/**/tests/**", "charts/app/testsuite/a.yaml", false],
    ["docs/?.md", "docs/a.md", true],
    ["docs/?.md", "docs/ab.md", false],
    ["docs/a**b.md", "docs/axxb.md", true],
    ["docs/a**b.md", "docs/a/b.md", false],
    ["docs/**", "docs", false],
    ["docs/*-*.md", "docs/a-b-c.md", true],
    ["v1.0/(draft)+[x].md", "v1.0/(draft)+[x].md", true],
    ["v1.0/*.md", "v1x0/a.md", false],
  ])("%s against %s → %s", (glob, path, expected) => {
    expect(globMatches(glob, path)).toBe(expected);
  });

  test("stays fast on patterns that make regular expressions backtrack", () => {
    const startedAt = performance.now();
    expect(globMatches("**/a/".repeat(60) + "x", "a/".repeat(500) + "y")).toBe(
      false,
    );
    expect(globMatches("*a".repeat(200) + "x", "a".repeat(2000))).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(2000);
  });
});

describe("rules", () => {
  const rules = `
rules:
  - paths: ["**"]
    metadata: { audiences: [users, operators], tier: docs }
    notes: [Shared note.]
  - paths: ["charts/app/**"]
    metadata: { chartName: app }
    notes: [Standard application chart., Shared note.]
  - paths: ["charts/**/tests/**"]
    metadata: { audiences: [operators] }
    notes: [Test fixture.]
`;

  test("later rules replace earlier values per key and notes accumulate once", () => {
    expect(resolve(rules, "charts/app/tests/ci.yaml")).toEqual({
      audiences: ["operators"],
      tier: "docs",
      chartName: "app",
      notes: ["Shared note.", "Standard application chart.", "Test fixture."],
    });
  });

  test("keeps values exactly as written", () => {
    expect(
      resolve(
        'rules: [{ paths: ["**"], metadata: { version: 1.10, reviewed: 2026-01-31, stable: true } }]',
        "README.md",
      ),
    ).toEqual({ version: "1.10", reviewed: "2026-01-31", stable: "true" });
  });

  test("ignores unknown fields", () => {
    expect(
      resolve(
        'future: 1\nrules: [{ paths: ["**"], metadata: { tier: docs }, future: 1 }]',
        "README.md",
      ),
    ).toEqual({ tier: "docs" });
  });

  test("accepts an empty rule list", () => {
    expect(resolve("rules: []", "README.md")).toEqual({});
  });

  test.each([
    ["", "must contain"],
    ["rule: []", "must contain"],
    ["- paths: [docs/**]", "must contain"],
    ["rules: [", "unexpected end"],
    ["rules: [{ metadata: { tier: docs } }]", "Rule 1, paths: Must be a list"],
    ["rules: [{ paths: [] }]", "Rule 1, paths: Must be a list"],
    [
      "rules: [{ paths: [a], metadata: { repo: x } }]",
      "Rule 1, metadata.repo: These keys are set by the connector",
    ],
    ["rules: [{ paths: [a], metadata: { bad key: x } }]", "bad key"],
    ["rules: [{ paths: [a], metadata: { tier: '' } }]", "tier"],
    ["rules: [{ paths: [a], metadata: { tier: { a: b } } }]", "tier"],
    ["frontMatter: [notes]", "frontMatter.0"],
  ])("rejects %j", (yaml, message) => {
    expect(() => MetadataRules.parse(yaml, { reservedKeys })).toThrow(message);
  });
});

describe("front matter", () => {
  const rules = `
frontMatter: [status, tags, owner]
rules:
  - paths: ["**"]
    metadata: { status: stable, team: docs }
`;

  test("copies only the listed fields and wins over the rules", () => {
    expect(
      resolve(
        rules,
        "docs/a.md",
        "---\ntitle: A\nstatus: draft\ntags: [x, y]\nowner: { name: z }\n---\n# A",
      ),
    ).toEqual({ status: "draft", tags: ["x", "y"], team: "docs" });
  });

  test.each([
    ["no front matter", "docs/a.md", "# A\n---\nstatus: draft\n---\n"],
    ["malformed front matter", "docs/a.md", "---\nstatus: [\n---\n# A"],
    ["a file that is not Markdown", "a.yaml", "---\nstatus: draft\n---\n"],
  ])("leaves the rules' labels alone for %s", (_, path, content) => {
    expect(resolve(rules, path, content)).toEqual({
      status: "stable",
      team: "docs",
    });
  });
});
