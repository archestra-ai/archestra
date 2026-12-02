"use client";

import { useState } from "react";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { WithPermissions } from "@/components/roles/with-permissions";
import {
  SettingsBlock,
  SettingsSaveBar,
  SettingsSectionStack,
} from "@/components/settings/settings-block";
import { useSettingDraft } from "@/components/settings/use-setting-draft";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  useOrganization,
  useUpdateSkillsSettings,
} from "@/lib/organization.query";

const MARKETPLACE_ACCESS_LABELS = {
  authenticated: "Require a token",
  anonymous: "Allow anonymous clones",
} as const;

export default function SkillsSettingsPage() {
  const { data: organization, isPending } = useOrganization();
  const updateSkillsSettingsMutation = useUpdateSkillsSettings(
    "Skills settings updated",
    "Failed to update Skills settings",
  );

  const catalogEnabled = useSettingDraft(
    organization?.onlineSkillCatalogEnabled ?? true,
  );
  const anonymousAccess = useSettingDraft(
    organization?.skillMarketplaceAnonymousAccess ?? false,
  );
  const [confirmingAnonymousAccess, setConfirmingAnonymousAccess] =
    useState(false);

  const hasChanges =
    !isPending && (catalogEnabled.changed || anonymousAccess.changed);

  // Only what the person changed: a setting they left alone is not theirs to
  // write, whatever this page last showed for it.
  const save = async () => {
    await updateSkillsSettingsMutation.mutateAsync({
      ...(catalogEnabled.changed
        ? { onlineSkillCatalogEnabled: catalogEnabled.value }
        : {}),
      ...(anonymousAccess.changed
        ? { skillMarketplaceAnonymousAccess: anonymousAccess.value }
        : {}),
    });
  };

  const handleSave = async () => {
    if (!hasChanges) return;
    // Opening the organization's skills to anyone is confirmed first.
    if (anonymousAccess.changed && anonymousAccess.value) {
      setConfirmingAnonymousAccess(true);
      return;
    }
    await save();
  };

  const handleCancel = () => {
    catalogEnabled.reset();
    anonymousAccess.reset();
  };

  if (isPending) {
    return null;
  }

  return (
    <SettingsSectionStack>
      <SettingsBlock
        title="Online skill catalog"
        description="Let people discover and import skills from the public online catalog — the popular-repository list, the skill index search, and GitHub and GitLab imports on the add-skill page. When disabled, the add-skill page opens the blank-template editor directly, and the catalog and Git import API endpoints are refused too, so scripts and agents cannot reach around the setting. Writing skills by hand stays available."
        control={
          <WithPermissions
            permissions={{ organizationSettings: ["update"] }}
            noPermissionHandle="tooltip"
          >
            {({ hasPermission }) => (
              <Switch
                aria-label="Online skill catalog"
                checked={catalogEnabled.value}
                onCheckedChange={catalogEnabled.set}
                disabled={
                  updateSkillsSettingsMutation.isPending || !hasPermission
                }
              />
            )}
          </WithPermissions>
        }
      />
      <SettingsBlock
        title="Skills marketplace access"
        description="How clients authenticate against the shared marketplace URL on the Connect page. With a token, each person clones as themselves and installs the skills they can see. Anonymous clones need no credential at all and expose the organization-wide skills to anyone who can reach this deployment; personal and team skills are never included."
        control={
          <WithPermissions
            permissions={{ organizationSettings: ["update"] }}
            noPermissionHandle="tooltip"
          >
            {({ hasPermission }) => (
              <Select
                value={anonymousAccess.value ? "anonymous" : "authenticated"}
                onValueChange={(value) =>
                  anonymousAccess.set(value === "anonymous")
                }
                disabled={
                  updateSkillsSettingsMutation.isPending || !hasPermission
                }
              >
                <SelectTrigger
                  className="w-56"
                  aria-label="Skills marketplace access"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(MARKETPLACE_ACCESS_LABELS).map(
                    ([value, label]) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ),
                  )}
                </SelectContent>
              </Select>
            )}
          </WithPermissions>
        }
      />
      <SettingsSaveBar
        hasChanges={hasChanges}
        isSaving={updateSkillsSettingsMutation.isPending}
        permissions={{ organizationSettings: ["update"] }}
        onSave={handleSave}
        onCancel={handleCancel}
      />
      <DeleteConfirmDialog
        open={confirmingAnonymousAccess}
        onOpenChange={setConfirmingAnonymousAccess}
        title="Allow anonymous clones?"
        description="Anyone who can reach this deployment will be able to clone the organization-wide skills without signing in. Personal and team skills stay private."
        confirmLabel="Allow anonymous clones"
        pendingLabel="Saving..."
        isPending={updateSkillsSettingsMutation.isPending}
        onConfirm={async () => {
          await save();
          setConfirmingAnonymousAccess(false);
        }}
      />
    </SettingsSectionStack>
  );
}
