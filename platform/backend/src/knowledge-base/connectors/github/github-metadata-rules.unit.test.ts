import { describe, expect, test } from "vitest";
import {
  GithubConfigSchema,
  type GithubMetadataRule,
} from "@/types/knowledge-connector";
import {
  compileGithubMetadataRules,
  resolveGithubFileMetadata,
} from "./github-metadata-rules";

function globMatches(glob: string, path: string): boolean {
  const compiled = compileGithubMetadataRules(
    [{ paths: [glob], metadata: { matched: "yes" } }],
    { owner: "acme", name: "charts" },
  );
  return resolveGithubFileMetadata(compiled, path).metadata.matched === "yes";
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
    ["v1.0/(draft)+[x].md", "v1.0/(draft)+[x].md", true],
    ["v1.0/*.md", "v1x0/a.md", false],
  ])("%s against %s → %s", (glob, path, expected) => {
    expect(globMatches(glob, path)).toBe(expected);
  });
});

describe("resolveGithubFileMetadata", () => {
  const rules: GithubMetadataRule[] = [
    {
      paths: ["**"],
      metadata: { audiences: ["users", "operators"], tier: "docs" },
      notes: ["Shared note."],
    },
    {
      repositories: ["Acme/Charts"],
      paths: ["charts/app/**"],
      metadata: { chartName: "app" },
      notes: ["Standard application chart.", "Shared note."],
    },
    {
      paths: ["charts/**/tests/**"],
      metadata: { audiences: ["operators"] },
      notes: ["Test fixture."],
    },
  ];

  test("later rules replace earlier values per key and notes accumulate once", () => {
    const compiled = compileGithubMetadataRules(rules, {
      owner: "acme",
      name: "charts",
    });
    expect(
      resolveGithubFileMetadata(compiled, "charts/app/tests/ci.yaml"),
    ).toEqual({
      metadata: { audiences: ["operators"], tier: "docs", chartName: "app" },
      notes: ["Shared note.", "Standard application chart.", "Test fixture."],
    });
  });

  test("skips rules scoped to other repositories", () => {
    const compiled = compileGithubMetadataRules(rules, {
      owner: "acme",
      name: "website",
    });
    expect(
      resolveGithubFileMetadata(compiled, "charts/app/values.yaml"),
    ).toEqual({
      metadata: { audiences: ["users", "operators"], tier: "docs" },
      notes: ["Shared note."],
    });
  });

  test("returns nothing without rules", () => {
    const compiled = compileGithubMetadataRules(undefined, {
      owner: "acme",
      name: "charts",
    });
    expect(resolveGithubFileMetadata(compiled, "README.md")).toEqual({
      metadata: {},
      notes: [],
    });
  });
});

describe("metadataRules schema", () => {
  const base = {
    type: "github" as const,
    githubUrl: "https://api.github.com",
    owner: "acme",
  };

  test("accepts literal values, lists and notes", () => {
    const result = GithubConfigSchema.safeParse({
      ...base,
      metadataRules: [
        {
          repositories: ["acme/charts"],
          paths: ["charts/app/**"],
          metadata: { chartName: "app", audiences: ["users"] },
          notes: ["Standard application chart."],
        },
      ],
    });
    expect(result.success).toBe(true);
  });

  test.each(["repo", "filePath", "kind", "notes", "labels"])(
    "rejects the connector's own key %s",
    (key) => {
      const result = GithubConfigSchema.safeParse({
        ...base,
        metadataRules: [{ paths: ["**"], metadata: { [key]: "x" } }],
      });
      expect(result.success).toBe(false);
    },
  );

  test("rejects a rule without paths", () => {
    const result = GithubConfigSchema.safeParse({
      ...base,
      metadataRules: [{ paths: [], metadata: { audience: "users" } }],
    });
    expect(result.success).toBe(false);
  });

  test("rejects malformed keys and empty values", () => {
    for (const metadata of [{ "bad key": "x" }, { tier: "" }, { tier: [] }]) {
      const result = GithubConfigSchema.safeParse({
        ...base,
        metadataRules: [{ paths: ["**"], metadata }],
      });
      expect(result.success).toBe(false);
    }
  });
});
