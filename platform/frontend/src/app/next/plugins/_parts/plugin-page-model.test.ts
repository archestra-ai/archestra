import { describe, expect, it } from "vitest";
import { blankPluginDraft } from "@/app/plugins/_parts/plugin-draft";
import { changedParts, withFileModes } from "./plugin-page-model";

describe("changedParts", () => {
  it("names the parts that differ", () => {
    const base = blankPluginDraft();
    expect(changedParts(base, base)).toEqual([]);
    expect(
      changedParts(base, {
        ...base,
        displayName: "New",
        supportedPlatforms: [...base.supportedPlatforms].reverse(),
        labels: [{ key: "team", value: "a" }],
      } as typeof base),
    ).toEqual(["Name", "Labels"]);
  });
});

describe("withFileModes", () => {
  it("keeps each file's mode across an edit and a rename", () => {
    const previous = [
      {
        path: "run.sh",
        content: "",
        encoding: "utf8" as const,
        mode: "100755" as const,
      },
      {
        path: "README.md",
        content: "",
        encoding: "utf8" as const,
        mode: "100644" as const,
      },
    ];
    const next = withFileModes(previous, [
      { path: "start.sh", content: "x", encoding: "utf8" },
      { path: "README.md", content: "y", encoding: "utf8" },
      { path: "new.txt", content: "", encoding: "utf8" },
    ]);
    expect(next.map((file) => file.mode)).toEqual([
      "100755",
      "100644",
      "100644",
    ]);
  });
});
