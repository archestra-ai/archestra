import type { archestraApiTypes } from "@archestra/shared";
import { useState } from "react";
import {
  type AppearanceDraft,
  appearanceDefaults,
  appearancePatch,
} from "@/app/settings/appearance/_parts/appearance-form";
import { useUpdateAppearanceSettings } from "@/lib/organization.query";

type Organization = archestraApiTypes.GetOrganizationResponses["200"];
type OrganizationField = Exclude<
  keyof AppearanceDraft,
  `notification${string}`
>;

/**
 * One appearance page's own fields, edited in place over what is saved:
 * only what was typed or picked is kept, so a refetch updates the rest, and
 * Save sends just this page's dirty fields (the other appearance pages keep
 * theirs). `sections` name the fields as the save bar lists them.
 */
export function useAppearanceFields<F extends OrganizationField>({
  organization,
  sections,
  canEdit,
  messages,
}: {
  organization: Organization;
  sections: readonly { name: string; fields: readonly F[] }[];
  canEdit: boolean;
  messages: [success: string, failure: string];
}) {
  const fields = sections.flatMap((section) => section.fields);
  const all = appearanceDefaults(organization, undefined);
  const saved = Object.fromEntries(
    fields.map((field) => [field, all[field]]),
  ) as Pick<AppearanceDraft, F>;
  const [edits, setEdits] = useState<Partial<Pick<AppearanceDraft, F>>>({});
  const draft = { ...saved, ...edits } as Pick<AppearanceDraft, F>;
  const update = useUpdateAppearanceSettings(...messages);

  const dirty = Object.fromEntries(
    fields
      .filter(
        (field) =>
          JSON.stringify(draft[field]) !== JSON.stringify(saved[field]),
      )
      .map((field) => [field, true]),
  ) as Partial<Record<F, boolean>>;
  const changes = sections
    .filter((section) => section.fields.some((field) => dirty[field]))
    .map((section) => section.name);

  const set = <K extends F>(field: K, value: AppearanceDraft[K]) => {
    if (canEdit) setEdits((current) => ({ ...current, [field]: value }));
  };
  const discard = () => setEdits({});
  /** Saves the dirty fields; true when they were saved. */
  const save = async () => {
    if (!canEdit || changes.length === 0 || update.isPending) return false;
    const patch = appearancePatch({ ...all, ...draft }, dirty);
    // The mutation puts the saved organization in the cache.
    if (!(await update.mutateAsync(patch))) return false;
    setEdits({});
    return true;
  };

  return {
    draft,
    saved,
    set,
    changes,
    discard,
    save,
    saving: update.isPending,
  };
}
