"use client";

import { ChoiceCards } from "@/components/kit/choice-card";
import { LoadError } from "@/components/kit/load-error";
import { RowList } from "@/components/kit/row-list";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import {
  useOrganization,
  useUpdateSkillsSettings,
} from "@/lib/organization.query";
import {
  ReadOnlyNotice,
  SettingsFrame,
  SwitchRow,
  useCanEditOrgSettings,
  useSettingsDraft,
} from "../_parts/settings-frame";

/**
 * How skills are found and shared: the public online catalog, and whether the
 * marketplace URL on Connect needs a token.
 */
export default function NextSkillsSettingsPage() {
  usePageTitle("Skills");
  const organization = useOrganization();
  return (
    <SettingsFrame title="Skills">
      {organization.data ? (
        <SkillsForm
          saved={{
            catalog: organization.data.onlineSkillCatalogEnabled,
            anonymous: organization.data.skillMarketplaceAnonymousAccess,
          }}
        />
      ) : organization.isError ? (
        <LoadError
          title="Couldn't load skills settings"
          error={organization.error}
          onRetry={() => void organization.refetch()}
        />
      ) : (
        <SectionStack>
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-32 w-full" />
        </SectionStack>
      )}
    </SettingsFrame>
  );
}

type Access = "authenticated" | "anonymous";

function SkillsForm({
  saved,
}: {
  saved: { catalog: boolean; anonymous: boolean };
}) {
  const canEdit = useCanEditOrgSettings();
  const update = useUpdateSkillsSettings(
    "Skills settings updated",
    "Failed to update Skills settings",
  );
  const { draft, changed, set, discard } = useSettingsDraft(saved);
  const changes = [
    changed.includes("catalog") && "Online catalog",
    changed.includes("anonymous") && "Marketplace access",
  ].filter((change): change is string => !!change);
  const locked = !canEdit || update.isPending;
  const save = async () => {
    if (!canEdit || changes.length === 0 || update.isPending) return;
    const result = await update.mutateAsync({
      onlineSkillCatalogEnabled: draft.catalog,
      skillMarketplaceAnonymousAccess: draft.anonymous,
    });
    if (result) discard();
  };
  return (
    <>
      <UnsavedPageGuard changes={changes} onSave={() => void save()} />
      <SectionStack>
        {canEdit === false && <ReadOnlyNotice />}
        <Section title="Adding skills">
          <RowList>
            <SwitchRow
              title="Online catalog"
              description="Search the public skill index and import from GitHub and GitLab. Off, skills are written by hand, and the catalog and Git import APIs refuse too."
              checked={draft.catalog}
              onCheckedChange={(value) => set("catalog", value)}
              disabled={locked}
            />
          </RowList>
        </Section>
        <Section title="Marketplace access">
          <ChoiceCards<Access>
            aria-label="Marketplace access"
            value={draft.anonymous ? "anonymous" : "authenticated"}
            onValueChange={(value) => set("anonymous", value === "anonymous")}
            disabled={locked}
            options={[
              {
                value: "authenticated",
                title: "Require a token",
                description:
                  "Each person clones as themselves and installs the skills they can see.",
              },
              {
                value: "anonymous",
                title: "Allow anonymous clones",
                description:
                  "Anyone who can reach this deployment gets the organization-wide skills. Personal and team skills are never included.",
              },
            ]}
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
