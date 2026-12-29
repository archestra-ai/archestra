"use client";

import type { archestraApiTypes, Permissions } from "@archestra/shared";
import { type ReactNode, useState } from "react";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { DisabledEnterpriseSection } from "@/components/disabled-enterprise-section";
// SPDX-SnippetEnd
import { LoadError } from "@/components/kit/load-error";
import { Notice } from "@/components/kit/notice";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { SaveBar } from "@/components/kit/save-bar";
import { SectionStack } from "@/components/kit/section";
import { Select } from "@/components/kit/select";
import { Skeleton } from "@/components/kit/skeleton";
import { Switch } from "@/components/kit/switch";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { SmallTeamTierBanner } from "@/components/small-team-tier-banner";
// SPDX-SnippetEnd
import { useHasPermissions } from "@/lib/auth/auth.query";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { useEnterpriseFeature } from "@/lib/config/config.query";
// SPDX-SnippetEnd
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useOrchestrator } from "@/lib/mcp/use-orchestrator";
import {
  useOrganization,
  useUpdateMcpSettings,
} from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import { RuntimeTiersSection } from "./_parts/runtime-tiers-section";

/**
 * MCP: how MCP servers are added and run. The settings are edited in place
 * and saved together; runtime tiers save from their own dialogs.
 */
export default function NextMcpSettingsPage() {
  usePageTitle("MCP");
  const organization = useOrganization();
  const { isDocker } = useOrchestrator();
  const { data: canEdit } = useHasPermissions(UPDATE);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title="MCP" />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        {organization.data ? (
          <SectionStack>
            {/* SPDX-SnippetBegin */}
            {/* SPDX-SnippetCopyrightText: 2026 Archestra Inc. */}
            {/* SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */}
            {!isDocker && (
              <SmallTeamTierBanner featureName="Idle hibernation" />
            )}
            {/* SPDX-SnippetEnd */}
            {canEdit === false && (
              <Notice tone="info">
                Your role can't change organization settings.
              </Notice>
            )}
            <McpSettingsForm
              saved={savedSettings(organization.data)}
              canEdit={canEdit === true}
            >
              <RuntimeTiersSection canEdit={canEdit === true} />
            </McpSettingsForm>
          </SectionStack>
        ) : organization.isError ? (
          <LoadError
            title="Couldn't load MCP settings"
            error={organization.error}
            onRetry={() => void organization.refetch()}
          />
        ) : (
          <SectionStack>
            <Skeleton className="h-40 w-full" />
            <Skeleton className="h-48 w-full" />
          </SectionStack>
        )}
      </div>
    </div>
  );
}

// === Internal helpers

const UPDATE: Permissions = { organizationSettings: ["update"] };

type Organization = archestraApiTypes.GetOrganizationResponses["200"];

type McpSettings = {
  personalAllTools: boolean;
  catalog: boolean;
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  hibernation: boolean;
  // SPDX-SnippetEnd
};

/** What the save bar names each setting. */
const CHANGE_NAMES: Record<keyof McpSettings, string> = {
  personalAllTools: "Personal tool mode",
  catalog: "Online catalog",
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  hibernation: "Idle hibernation",
  // SPDX-SnippetEnd
};

function savedSettings(organization: Organization): McpSettings {
  return {
    personalAllTools: organization.defaultPersonalAgentAccessAllTools ?? true,
    catalog: organization.onlineMcpCatalogEnabled ?? true,
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    hibernation: organization.mcpIdleHibernationEnabled ?? false,
    // SPDX-SnippetEnd
  };
}

function McpSettingsForm({
  saved,
  canEdit,
  children,
}: {
  saved: McpSettings;
  canEdit: boolean;
  /** The sections after the settings, above the save bar. */
  children: ReactNode;
}) {
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  const enterpriseCoreActive = useEnterpriseFeature("core");
  // SPDX-SnippetEnd
  const { isDocker } = useOrchestrator();
  // Only what was changed: a refetch updates the rest.
  const [edits, setEdits] = useState<Partial<McpSettings>>({});
  const draft: McpSettings = { ...saved, ...edits };
  const update = useUpdateMcpSettings(
    "MCP settings saved",
    "Couldn't save MCP settings",
  );
  const changed = (Object.keys(CHANGE_NAMES) as (keyof McpSettings)[]).filter(
    (key) => draft[key] !== saved[key],
  );
  const changes = changed.map((key) => CHANGE_NAMES[key]);
  const set = <K extends keyof McpSettings>(key: K, value: McpSettings[K]) =>
    setEdits((current) => ({ ...current, [key]: value }));
  const locked = !canEdit || update.isPending;

  const save = async () => {
    if (!canEdit || changed.length === 0 || update.isPending) return;
    // Only the settings that moved, so saving the catalog never re-asserts an
    // enterprise setting the caller may not be allowed to set.
    const saved = await update.mutateAsync({
      ...(changed.includes("catalog")
        ? { onlineMcpCatalogEnabled: draft.catalog }
        : {}),
      ...(changed.includes("personalAllTools")
        ? { defaultPersonalAgentAccessAllTools: draft.personalAllTools }
        : {}),
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      ...(changed.includes("hibernation")
        ? { mcpIdleHibernationEnabled: draft.hibernation }
        : {}),
      // SPDX-SnippetEnd
    });
    if (saved) setEdits({});
  };

  return (
    <>
      <UnsavedPageGuard changes={changes} onSave={() => void save()} />
      <RowList aria-label="MCP settings">
        <RowListItem
          wrap
          title="Personal tool mode"
          description="The tools new My Assistant agents and personal MCP gateways start with. Existing ones keep theirs."
          trailing={
            <Select
              aria-label="Personal tool mode"
              className="w-48"
              disabled={locked}
              value={draft.personalAllTools ? "all" : "custom"}
              onValueChange={(value) =>
                set("personalAllTools", value === "all")
              }
              options={[
                {
                  value: "all",
                  label: "All",
                  description: "Every tool they can use",
                },
                {
                  value: "custom",
                  label: "Custom",
                  description: "Assigned tools only",
                },
              ]}
            />
          }
        />
        <RowListItem
          title="Online catalog"
          description="Lets people add MCP servers from the public online catalog. When off, new servers are always set up by hand."
          trailing={
            <Switch
              aria-label="Online catalog"
              checked={draft.catalog}
              disabled={locked}
              onCheckedChange={(on) => set("catalog", on)}
            />
          }
        />
        {/* SPDX-SnippetBegin */}
        {/* SPDX-SnippetCopyrightText: 2026 Archestra Inc. */}
        {/* SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */}
        {!isDocker && (
          <DisabledEnterpriseSection disabled={!enterpriseCoreActive}>
            <RowListItem
              title="Idle hibernation"
              description="Scales self-hosted MCP servers nobody is using down to zero until their next tool call."
              trailing={
                <Switch
                  aria-label="Idle hibernation"
                  checked={draft.hibernation}
                  disabled={locked || !enterpriseCoreActive}
                  onCheckedChange={(on) => set("hibernation", on)}
                />
              }
            />
          </DisabledEnterpriseSection>
        )}
        {/* SPDX-SnippetEnd */}
      </RowList>
      {children}
      {canEdit && (
        <SaveBar
          changes={changes}
          saving={update.isPending}
          onDiscard={() => setEdits({})}
          onSave={() => void save()}
        />
      )}
    </>
  );
}
