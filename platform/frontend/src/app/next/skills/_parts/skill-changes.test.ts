import { describe, expect, it } from "vitest";
import type { SkillDraft } from "@/app/skills/_parts/skill-draft";
import { setManifestFrontmatterField } from "@/lib/skills/manifest-compose";
import { skillChanges } from "./skill-changes";

const MANIFEST = "---\nname: alpha\ndescription: Does a thing\n---\n\nBody\n";

function draft(fields: Partial<SkillDraft> = {}): SkillDraft {
  return {
    manifest: MANIFEST,
    files: [],
    environmentIds: [],
    labels: [],
    icon: null,
    ...fields,
  } as SkillDraft;
}

describe("skillChanges", () => {
  it("is empty for an untouched draft", () => {
    expect(skillChanges({ draft: draft(), saved: draft() })).toEqual([]);
  });

  it("tells a rename from an instructions edit", () => {
    const renamed = setManifestFrontmatterField({
      manifest: MANIFEST,
      field: "name",
      value: "beta",
    });
    expect(
      skillChanges({ draft: draft({ manifest: renamed }), saved: draft() }),
    ).toEqual(["Name"]);
    expect(
      skillChanges({
        draft: draft({ manifest: `${renamed}More\n` }),
        saved: draft(),
      }),
    ).toEqual(["Name", "Instructions"]);
  });

  it("lists description, files, access, environments, labels and icon", () => {
    const described = setManifestFrontmatterField({
      manifest: MANIFEST,
      field: "description",
      value: "Does another thing",
    });
    expect(
      skillChanges({
        draft: draft({
          manifest: described,
          files: [{ path: "a.md", content: "x" }] as SkillDraft["files"],
          environmentIds: ["env-1"],
          labels: [{ key: "team", value: "x" }] as SkillDraft["labels"],
          icon: "🔥",
        }),
        saved: draft(),
        permissionsDirty: true,
      }),
    ).toEqual([
      "Description",
      "Files",
      "Visibility and Promotion",
      "Environments",
      "Labels",
      "Icon",
    ]);
  });
});
