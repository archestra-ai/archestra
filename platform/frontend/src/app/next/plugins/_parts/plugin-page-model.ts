import type { PluginFileDraft } from "@/app/plugins/_parts/plugin-content-fields";
import type { PluginDraft } from "@/app/plugins/_parts/plugin-draft";

/**
 * The names of the parts of a plugin's page whose draft differs from what is
 * saved, for the save bar ("Name, Files") and "Leave without saving?".
 */
export function changedParts(base: PluginDraft, draft: PluginDraft): string[] {
  const differs = (a: unknown, b: unknown) =>
    JSON.stringify(a) !== JSON.stringify(b);
  return [
    differs(base.displayName, draft.displayName) && "Name",
    differs(base.icon, draft.icon) && "Icon",
    differs(base.description, draft.description) && "Description",
    differs(base.clientType, draft.clientType) && "Client",
    differs(
      [...base.supportedPlatforms].sort(),
      [...draft.supportedPlatforms].sort(),
    ) && "Platforms",
    differs(base.files, draft.files) && "Files",
    differs(
      base.labels.map(({ key, value }) => [key, value]),
      draft.labels.map(({ key, value }) => [key, value]),
    ) && "Labels",
  ].filter((name): name is string => typeof name === "string");
}

/**
 * The files after an edit in the file editor, which knows paths and content
 * but not the executable bit: a file keeps its mode across an edit, and a
 * renamed one keeps the mode of the file it was at that place.
 */
export function withFileModes(
  previous: readonly PluginFileDraft[],
  next: readonly Omit<PluginFileDraft, "mode">[],
): PluginFileDraft[] {
  const modesByPath = new Map(previous.map((file) => [file.path, file.mode]));
  return next.map((file, index) => ({
    ...file,
    mode: modesByPath.get(file.path) ?? previous[index]?.mode ?? "100644",
  }));
}
