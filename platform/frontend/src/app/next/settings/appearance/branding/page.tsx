"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { useState } from "react";
import {
  type AppearanceDraft,
  appearanceDefaults,
  appearancePatch,
} from "@/app/settings/appearance/_parts/appearance-form";
import { Card } from "@/components/kit/card";
import { Field, Input, Textarea } from "@/components/kit/field";
import { LoadError } from "@/components/kit/load-error";
import { Notice } from "@/components/kit/notice";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import { SmallTeamTierBanner } from "@/components/small-team-tier-banner";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import {
  useOrganizationWithImages,
  useUpdateAppearanceSettings,
} from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import { type BrandImageField, BrandImages } from "./_parts/brand-images";
import { ThemePalettes } from "./_parts/theme-palettes";

type Organization = archestraApiTypes.GetOrganizationResponses["200"];

/**
 * Branding: the organization's name and the text around it, its logos, and
 * its color theme. Edited in place; the save bar saves them together.
 */
export default function NextBrandingPage() {
  usePageTitle("Branding");
  const { data: canRead } = useHasPermissions({
    organizationSettings: ["read"],
  });
  const { data: canEdit } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const organization = useOrganizationWithImages(canRead === true);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title="Branding" />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        {organization.data ? (
          <BrandingForm
            organization={organization.data}
            canEdit={canEdit === true}
          />
        ) : organization.isError ? (
          <LoadError
            title="Couldn't load branding"
            error={organization.error}
            onRetry={() => void organization.refetch()}
          />
        ) : (
          <SectionStack>
            <Skeleton className="h-64 w-full" />
            <Skeleton className="h-40 w-full" />
          </SectionStack>
        )}
      </div>
    </div>
  );
}

// === Internal helpers

type BrandingDraft = Pick<AppearanceDraft, BrandingField>;

type BrandingField = (typeof SECTIONS)[number]["fields"][number];

/** The page's sections, by the fields each one holds, as the save bar names them. */
const SECTIONS = [
  { name: "Name", fields: ["appName", "ogDescription", "footerText"] },
  {
    name: "Logos",
    fields: ["logo", "logoDark", "iconLogo", "iconLogoDark", "favicon"],
  },
  { name: "Color theme", fields: ["theme"] },
] as const;

const FIELDS = SECTIONS.flatMap((section) => section.fields);

function brandingDefaults(organization: Organization): BrandingDraft {
  const all = appearanceDefaults(organization, undefined);
  return Object.fromEntries(
    FIELDS.map((field) => [field, all[field]]),
  ) as BrandingDraft;
}

function BrandingForm({
  organization,
  canEdit,
}: {
  organization: Organization;
  canEdit: boolean;
}) {
  const saved = brandingDefaults(organization);
  // Only what was typed or picked: a refetch updates every other field.
  const [edits, setEdits] = useState<Partial<BrandingDraft>>({});
  const draft: BrandingDraft = { ...saved, ...edits };
  const update = useUpdateAppearanceSettings(
    "Branding saved",
    "Couldn't save branding",
  );
  const dirty = Object.fromEntries(
    FIELDS.filter((field) => draft[field] !== saved[field]).map((field) => [
      field,
      true,
    ]),
  ) as Partial<Record<BrandingField, boolean>>;
  const changes = SECTIONS.filter((section) =>
    section.fields.some((field) => dirty[field]),
  ).map((section) => section.name);

  const set = <K extends BrandingField>(field: K, value: BrandingDraft[K]) => {
    if (canEdit) setEdits((current) => ({ ...current, [field]: value }));
  };
  const discard = () => setEdits({});
  const save = async () => {
    if (!canEdit || changes.length === 0 || update.isPending) return;
    // The rest of the appearance draft is left as saved: only branding is dirty.
    const patch = appearancePatch(
      { ...appearanceDefaults(organization, undefined), ...draft },
      dirty,
    );
    // The mutation puts the saved organization in the cache.
    if (await update.mutateAsync(patch)) setEdits({});
  };

  return (
    <>
      <UnsavedPageGuard changes={changes} onSave={() => void save()} />
      <SectionStack>
        <SmallTeamTierBanner />
        {!canEdit && (
          <Notice tone="info">
            Your role can't change organization settings.
          </Notice>
        )}
        <Section title="Name">
          <Card className="space-y-4">
            <fieldset disabled={!canEdit} className="min-w-0 space-y-4">
              <Field
                label="App name"
                hint="Browser tab title and the names of built-in MCP tools."
                optional
              >
                <Input
                  value={draft.appName}
                  maxLength={100}
                  placeholder="Default app name"
                  onChange={(event) => set("appName", event.target.value)}
                />
              </Field>
              <Field
                label="Link preview description"
                hint="Shown when someone shares a link to the app."
                optional
              >
                <Textarea
                  value={draft.ogDescription}
                  maxLength={500}
                  rows={2}
                  onChange={(event) => set("ogDescription", event.target.value)}
                />
              </Field>
              <Field
                label="Footer text"
                hint="Shown in the footer beside the version number."
                optional
              >
                <Input
                  value={draft.footerText}
                  maxLength={500}
                  placeholder="The version number only"
                  onChange={(event) => set("footerText", event.target.value)}
                />
              </Field>
            </fieldset>
          </Card>
        </Section>
        <Section title="Logos">
          <BrandImages
            values={draft}
            disabled={!canEdit}
            onChange={(field: BrandImageField, value) => set(field, value)}
          />
        </Section>
        <Section title="Color theme">
          <ThemePalettes
            value={draft.theme}
            disabled={!canEdit}
            onChange={(value) => set("theme", value as BrandingDraft["theme"])}
          />
        </Section>
      </SectionStack>
      {canEdit && (
        <SaveBar
          changes={changes}
          saving={update.isPending}
          onDiscard={discard}
          onSave={() => void save()}
        />
      )}
    </>
  );
}
