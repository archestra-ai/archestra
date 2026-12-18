import { describe, expect, test } from "vitest";
import type { GithubConfig } from "@/types/knowledge-connector";
import {
  githubRepositorySettingsWriteError,
  githubSyncConfigurationChanged,
} from "./github-settings-compatibility";

const base: GithubConfig = {
  type: "github",
  githubUrl: "https://api.github.com",
  owner: "acme",
  includeRepositoryFiles: true,
};
const rules: GithubConfig["metadataRules"] = [
  { paths: ["docs/**"], metadata: { audience: "users" } },
];

describe("metadata rules and GitHub settings writes", () => {
  test("changing metadata rules keeps the sync cursor", () => {
    expect(
      githubSyncConfigurationChanged(
        { ...base, metadataRules: rules },
        {
          ...base,
          metadataRules: [{ paths: ["**"], metadata: { audience: "all" } }],
        },
      ),
    ).toBe(false);
    expect(
      githubSyncConfigurationChanged(base, { ...base, metadataRules: rules }),
    ).toBe(false);
  });

  test("a write that omits existing metadata rules is refused", () => {
    expect(
      githubRepositorySettingsWriteError(
        { ...base, metadataRules: rules },
        base,
      ),
    ).toMatch(/metadata rules/);
  });

  test("an explicit empty list removes them", () => {
    expect(
      githubRepositorySettingsWriteError(
        { ...base, metadataRules: rules },
        { ...base, metadataRules: [] },
      ),
    ).toBeNull();
  });
});
