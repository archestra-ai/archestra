"use client";

import { DocsPage, getDocsUrl } from "@archestra/shared";
import { LoadError } from "@/components/kit/load-error";
import { RowList } from "@/components/kit/row-list";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import {
  useOrganization,
  useUpdateSecuritySettings,
} from "@/lib/organization.query";
import {
  DocsButton,
  ReadOnlyNotice,
  SettingsFrame,
  SwitchRow,
  useCanEditOrgSettings,
  useSettingsDraft,
} from "../_parts/settings-frame";

/**
 * How a new app starts when an agent makes one: disabled, locked, or both.
 * Apps that already exist keep their state.
 */
export default function NextAppsSettingsPage() {
  usePageTitle("Apps");
  const organization = useOrganization();
  return (
    <SettingsFrame
      title="Apps"
      actions={
        <DocsButton
          href={getDocsUrl(DocsPage.PlatformApps, "defaults-for-new-apps")}
          label="Defaults for new apps"
        />
      }
    >
      {organization.data ? (
        <AppsForm
          saved={{
            disabled: organization.data.newAppsDisabledByDefault ?? false,
            locked: organization.data.newAppsLockedByDefault ?? false,
          }}
        />
      ) : organization.isError ? (
        <LoadError
          title="Couldn't load app settings"
          error={organization.error}
          onRetry={() => void organization.refetch()}
        />
      ) : (
        <Skeleton className="h-32 w-full" />
      )}
    </SettingsFrame>
  );
}

function AppsForm({
  saved,
}: {
  saved: { disabled: boolean; locked: boolean };
}) {
  const canEdit = useCanEditOrgSettings();
  const update = useUpdateSecuritySettings(
    "App settings updated",
    "Failed to update app settings",
  );
  const { draft, changed, set, discard } = useSettingsDraft(saved);
  const changes = changed.length > 0 ? ["New apps"] : [];
  const save = async () => {
    if (!canEdit || changes.length === 0 || update.isPending) return;
    const result = await update.mutateAsync({
      newAppsDisabledByDefault: draft.disabled,
      newAppsLockedByDefault: draft.locked,
    });
    if (result) discard();
  };
  return (
    <>
      <UnsavedPageGuard changes={changes} onSave={() => void save()} />
      <SectionStack>
        {canEdit === false && <ReadOnlyNotice />}
        <Section title="New apps">
          <RowList>
            <SwitchRow
              title="Start disabled"
              description="Only its author sees it, and no agent can run it, until the author enables it."
              checked={draft.disabled}
              onCheckedChange={(value) => set("disabled", value)}
              disabled={!canEdit || update.isPending}
            />
            <SwitchRow
              title="Start locked"
              description="Agents can't change it until someone unlocks it."
              checked={draft.locked}
              onCheckedChange={(value) => set("locked", value)}
              disabled={!canEdit || update.isPending}
            />
          </RowList>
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
