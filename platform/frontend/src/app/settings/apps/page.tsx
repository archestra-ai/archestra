"use client";

import { DocsPage, getDocsUrl } from "@archestra/shared";
import { ExternalDocsLink } from "@/components/external-docs-link";
import { WithPermissions } from "@/components/roles/with-permissions";
import {
  SettingsBlock,
  SettingsSaveBar,
  SettingsSectionStack,
} from "@/components/settings/settings-block";
import { useSettingDraft } from "@/components/settings/use-setting-draft";
import { Switch } from "@/components/ui/switch";
import {
  useOrganization,
  useUpdateSecuritySettings,
} from "@/lib/organization.query";

/**
 * How apps behave when an agent creates one. Both settings apply to new apps
 * only — an app that already exists is never retroactively disabled or locked.
 */
export default function AppsSettingsPage() {
  const { data: organization, isPending } = useOrganization();
  const updateMutation = useUpdateSecuritySettings(
    "Apps settings updated",
    "Failed to update Apps settings",
  );

  const disabledByDefault = useSettingDraft(
    organization?.newAppsDisabledByDefault ?? false,
  );
  const lockedByDefault = useSettingDraft(
    organization?.newAppsLockedByDefault ?? false,
  );

  const hasChanges =
    !isPending && (disabledByDefault.changed || lockedByDefault.changed);

  // Only what the person changed: a setting they left alone is not theirs to
  // write, whatever this page last showed for it.
  const handleSave = async () => {
    if (!hasChanges) return;
    await updateMutation.mutateAsync({
      ...(disabledByDefault.changed
        ? { newAppsDisabledByDefault: disabledByDefault.value }
        : {}),
      ...(lockedByDefault.changed
        ? { newAppsLockedByDefault: lockedByDefault.value }
        : {}),
    });
  };

  const handleCancel = () => {
    disabledByDefault.reset();
    lockedByDefault.reset();
  };

  // Switches drawn before the organization arrives would show "off" for a
  // setting that is on.
  if (isPending) {
    return null;
  }

  return (
    <SettingsSectionStack>
      <SettingsBlock
        title="Disable new apps by default"
        description={
          <>
            Create every new app disabled: author-only, invisible to agents and
            runnable by nobody until its author enables it in App settings. The
            chat it was created in can finish building it first, so a new app is
            not stranded as an empty shell. Existing apps are unaffected.{" "}
            <ExternalDocsLink
              href={getDocsUrl(DocsPage.PlatformApps, "defaults-for-new-apps")}
              className="text-primary hover:underline"
              showIcon={false}
            >
              Learn more
            </ExternalDocsLink>
          </>
        }
        control={
          <WithPermissions
            permissions={{ organizationSettings: ["update"] }}
            noPermissionHandle="tooltip"
          >
            {({ hasPermission }) => (
              <Switch
                aria-label="Disable new apps by default"
                checked={disabledByDefault.value}
                onCheckedChange={disabledByDefault.set}
                disabled={updateMutation.isPending || !hasPermission}
              />
            )}
          </WithPermissions>
        }
      />
      <SettingsBlock
        title="Lock new apps by default"
        description={
          <>
            Create every new app locked: immutable to agents until a user
            unlocks it, in App settings or by asking an agent directly. The chat
            it was created in can finish building it first, so a new app is not
            frozen as an empty shell. Existing apps are unaffected.{" "}
            <ExternalDocsLink
              href={getDocsUrl(DocsPage.PlatformApps, "locking-an-app")}
              className="text-primary hover:underline"
              showIcon={false}
            >
              Learn more
            </ExternalDocsLink>
          </>
        }
        control={
          <WithPermissions
            permissions={{ organizationSettings: ["update"] }}
            noPermissionHandle="tooltip"
          >
            {({ hasPermission }) => (
              <Switch
                aria-label="Lock new apps by default"
                checked={lockedByDefault.value}
                onCheckedChange={lockedByDefault.set}
                disabled={updateMutation.isPending || !hasPermission}
              />
            )}
          </WithPermissions>
        }
      />
      <SettingsSaveBar
        hasChanges={hasChanges}
        isSaving={updateMutation.isPending}
        permissions={{ organizationSettings: ["update"] }}
        onSave={handleSave}
        onCancel={handleCancel}
      />
    </SettingsSectionStack>
  );
}
