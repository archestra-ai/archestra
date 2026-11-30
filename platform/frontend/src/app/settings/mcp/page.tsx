"use client";

import type { Permissions } from "@archestra/shared";
import { useEffect, useState } from "react";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { DisabledEnterpriseSection } from "@/components/disabled-enterprise-section";
import { WithPermissions } from "@/components/roles/with-permissions";
import {
  SettingsBlock,
  SettingsSaveBar,
  SettingsSectionStack,
} from "@/components/settings/settings-block";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { SmallTeamTierBanner } from "@/components/small-team-tier-banner";
// SPDX-SnippetEnd
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useHasPermissions } from "@/lib/auth/auth.query";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { useEnterpriseFeature } from "@/lib/config/config.query";
// SPDX-SnippetEnd
import {
  useIsGlobalAdmin,
  useOrganization,
  useUpdateMcpSettings,
} from "@/lib/organization.query";
import { McpRuntimeTiersBlock } from "./_parts/mcp-runtime-tiers-block";

const TOGGLE_OPTION_LABELS = {
  enabled: "Enabled",
  disabled: "Disabled",
} as const;

const MCP_SETTINGS_PERMISSIONS: Permissions = {
  organizationSettings: ["update"],
};

export default function McpSettingsPage() {
  const { data: canEditTiers } = useHasPermissions(MCP_SETTINGS_PERMISSIONS);
  const { isGlobalAdmin } = useIsGlobalAdmin();
  const { data: organization, isPending } = useOrganization();
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  const enterpriseCoreActive = useEnterpriseFeature("core");
  // SPDX-SnippetEnd
  const updateMcpSettingsMutation = useUpdateMcpSettings(
    "MCP settings updated",
    "Failed to update MCP settings",
  );

  const serverCatalogEnabled = organization?.onlineMcpCatalogEnabled ?? true;
  const serverPersonalAccessAllTools =
    organization?.defaultPersonalAgentAccessAllTools ?? true;
  const [personalAccessAllTools, setPersonalAccessAllTools] = useState(
    serverPersonalAccessAllTools,
  );
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  const serverHibernationEnabled =
    organization?.mcpIdleHibernationEnabled ?? false;
  // SPDX-SnippetEnd
  const [catalogEnabled, setCatalogEnabled] = useState(serverCatalogEnabled);
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  const [hibernationEnabled, setHibernationEnabled] = useState(
    serverHibernationEnabled,
  );
  // SPDX-SnippetEnd

  useEffect(() => {
    if (organization) {
      setCatalogEnabled(organization.onlineMcpCatalogEnabled);
      setPersonalAccessAllTools(
        organization.defaultPersonalAgentAccessAllTools ?? true,
      );
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      setHibernationEnabled(organization.mcpIdleHibernationEnabled);
      // SPDX-SnippetEnd
    }
  }, [organization]);

  const catalogChanged = !isPending && catalogEnabled !== serverCatalogEnabled;
  const personalToolModeChanged =
    !isPending && personalAccessAllTools !== serverPersonalAccessAllTools;
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  const hibernationChanged =
    !isPending && hibernationEnabled !== serverHibernationEnabled;
  // SPDX-SnippetEnd
  const hasChanges =
    personalToolModeChanged ||
    catalogChanged /* SPDX-SnippetBegin */ ||
    /* SPDX-SnippetCopyrightText: 2026 Archestra Inc. */
    /* SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */ hibernationChanged; /* SPDX-SnippetEnd */

  const handleSave = async () => {
    if (!hasChanges) return;
    // Only the fields the user actually moved go in the payload, so saving the
    // catalog setting never re-asserts an enterprise-gated one the caller may
    // not be allowed to set.
    await updateMcpSettingsMutation.mutateAsync({
      ...(catalogChanged ? { onlineMcpCatalogEnabled: catalogEnabled } : {}),
      ...(personalToolModeChanged
        ? { defaultPersonalAgentAccessAllTools: personalAccessAllTools }
        : {}),
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      ...(hibernationChanged
        ? { mcpIdleHibernationEnabled: hibernationEnabled }
        : {}),
      // SPDX-SnippetEnd
    });
  };

  const handleCancel = () => {
    setCatalogEnabled(serverCatalogEnabled);
    setPersonalAccessAllTools(serverPersonalAccessAllTools);
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    setHibernationEnabled(serverHibernationEnabled);
    // SPDX-SnippetEnd
  };

  if (isPending) {
    return null;
  }

  return (
    <>
      {/* SPDX-SnippetBegin */}
      {/* SPDX-SnippetCopyrightText: 2026 Archestra Inc. */}
      {/* SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */}
      <SmallTeamTierBanner featureName="Idle hibernation" />
      {/* SPDX-SnippetEnd */}
      <SettingsSectionStack>
        <SettingsBlock
          title="Default personal tool mode"
          description="Applies to new My Assistant agents and personal MCP gateways. Existing objects are unchanged."
          control={
            <WithPermissions
              permissions={MCP_SETTINGS_PERMISSIONS}
              noPermissionHandle="tooltip"
            >
              {({ hasPermission }) => (
                <Select
                  value={personalAccessAllTools ? "all" : "custom"}
                  onValueChange={(value) =>
                    setPersonalAccessAllTools(value === "all")
                  }
                  disabled={
                    updateMcpSettingsMutation.isPending || !hasPermission
                  }
                >
                  <SelectTrigger
                    className="w-48"
                    aria-label="Default personal tool mode"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent
                    position="popper"
                    align="end"
                    side="bottom"
                    className="w-48 whitespace-nowrap"
                  >
                    <SelectItem value="all" description="All accessible tools">
                      All
                    </SelectItem>
                    <SelectItem
                      value="custom"
                      description="Assigned tools only"
                    >
                      Custom
                    </SelectItem>
                  </SelectContent>
                </Select>
              )}
            </WithPermissions>
          }
        />
        <SettingsBlock
          title="Online MCP catalog"
          description="Let people add MCP servers from the public online catalog. When disabled, new servers are always configured manually."
          control={
            <ToggleControl
              label="Online MCP catalog"
              value={catalogEnabled}
              onChange={setCatalogEnabled}
              isSaving={updateMcpSettingsMutation.isPending}
            />
          }
        />
        {/* SPDX-SnippetBegin */}
        {/* SPDX-SnippetCopyrightText: 2026 Archestra Inc. */}
        {/* SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */}
        {/* Only this block is enterprise — the catalog setting above stays
            available to every deployment. */}
        <DisabledEnterpriseSection disabled={!enterpriseCoreActive}>
          <SettingsBlock
            title="Idle hibernation"
            description="Hibernates self-hosted MCP servers that go unused, scaling them to zero until the next tool call."
            control={
              <ToggleControl
                label="Idle hibernation"
                value={hibernationEnabled}
                onChange={setHibernationEnabled}
                isSaving={updateMcpSettingsMutation.isPending}
              />
            }
          />
        </DisabledEnterpriseSection>
        {/* SPDX-SnippetEnd */}
        <McpRuntimeTiersBlock
          canEdit={isGlobalAdmin && canEditTiers === true}
        />
        <SettingsSaveBar
          hasChanges={hasChanges}
          isSaving={updateMcpSettingsMutation.isPending}
          permissions={MCP_SETTINGS_PERMISSIONS}
          onSave={handleSave}
          onCancel={handleCancel}
        />
      </SettingsSectionStack>
    </>
  );
}

/** Enabled/disabled select shared by every block on this page. */
function ToggleControl({
  label,
  value,
  onChange,
  isSaving,
}: {
  /** The setting's title: the select's accessible name. */
  label: string;
  value: boolean;
  onChange: (next: boolean) => void;
  isSaving: boolean;
}) {
  return (
    <WithPermissions
      permissions={MCP_SETTINGS_PERMISSIONS}
      noPermissionHandle="tooltip"
    >
      {({ hasPermission }) => (
        <Select
          value={value ? "enabled" : "disabled"}
          onValueChange={(next) => onChange(next === "enabled")}
          disabled={isSaving || !hasPermission}
        >
          <SelectTrigger className="w-48" aria-label={label}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {Object.entries(TOGGLE_OPTION_LABELS).map(
              ([optionValue, label]) => (
                <SelectItem key={optionValue} value={optionValue}>
                  {label}
                </SelectItem>
              ),
            )}
          </SelectContent>
        </Select>
      )}
    </WithPermissions>
  );
}
