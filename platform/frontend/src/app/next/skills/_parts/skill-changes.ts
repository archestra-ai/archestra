import type { SkillDraft } from "@/app/skills/_parts/skill-draft";
import { setManifestFrontmatterField } from "@/lib/skills/manifest-compose";
import { parseManifestFields } from "@/lib/skills/manifest-read";

/**
 * The names of the parts of a skill the draft changed, as the save bar and
 * the leave prompt list them: "Name, Instructions, Files".
 *
 * Name and description live in SKILL.md's frontmatter, so the manifest is
 * compared with both set back to the saved values: what is left over is a
 * change to the instructions themselves.
 */
export function skillChanges({
  draft,
  saved,
  permissionsDirty = false,
}: {
  draft: SkillDraft;
  saved: SkillDraft;
  permissionsDirty?: boolean;
}): string[] {
  const now = parseManifestFields(draft.manifest);
  const was = parseManifestFields(saved.manifest);
  const nameChanged = (now.name ?? "") !== (was.name ?? "");
  const descriptionChanged =
    (now.description ?? "") !== (was.description ?? "");
  let comparable = saved.manifest;
  if (nameChanged) {
    comparable = setManifestFrontmatterField({
      manifest: comparable,
      field: "name",
      value: now.name ?? "",
    });
  }
  if (descriptionChanged) {
    comparable = setManifestFrontmatterField({
      manifest: comparable,
      field: "description",
      value: now.description ?? "",
    });
  }
  const instructionsChanged = comparable !== draft.manifest;
  const filesChanged =
    draft.files.length !== saved.files.length ||
    draft.files.some(
      (file, i) =>
        file.path !== saved.files[i]?.path ||
        file.content !== saved.files[i]?.content ||
        file.encoding !== saved.files[i]?.encoding,
    );
  const environmentsChanged =
    draft.environmentIds.length !== saved.environmentIds.length ||
    draft.environmentIds.some((id, i) => id !== saved.environmentIds[i]);
  const labelsChanged =
    draft.labels.length !== saved.labels.length ||
    draft.labels.some(
      (label, i) =>
        label.key !== saved.labels[i]?.key ||
        label.value !== saved.labels[i]?.value,
    );
  const grantsChanged =
    JSON.stringify(draft.initialGrants ?? []) !==
    JSON.stringify(saved.initialGrants ?? []);
  return [
    nameChanged && "Name",
    descriptionChanged && "Description",
    instructionsChanged && "Instructions",
    filesChanged && "Files",
    (permissionsDirty || grantsChanged) && "Visibility and Promotion",
    environmentsChanged && "Environments",
    labelsChanged && "Labels",
    draft.icon !== saved.icon && "Icon",
  ].filter((name): name is string => typeof name === "string");
}
