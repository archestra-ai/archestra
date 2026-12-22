"use client";

import {
  type archestraApiTypes,
  type ModelProviderOverrides,
  type Permissions,
  pruneIntegrationOverrides,
  type SupportedProvider,
  SupportedProviders,
} from "@archestra/shared";
import { type ReactNode, useState } from "react";
import {
  type DraftEntry,
  toDraft,
  toOverride,
} from "@/app/settings/llm/_parts/model-provider-cards";
import { DisabledEnterpriseSection } from "@/components/disabled-enterprise-section";
import { LoadError } from "@/components/kit/load-error";
import { Notice } from "@/components/kit/notice";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { Switch } from "@/components/kit/switch";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import Link from "@/components/link";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  type AutoRoutingState,
  useAutoRoutingState,
  useUpdateAutoRoutingState,
} from "@/lib/auto-routing.query";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import dynamic from "@/lib/dynamic";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import {
  type LogArchiveStatus,
  useLogArchive,
  useUpdateLogArchive,
} from "@/lib/log-archive.query";
import {
  useOrganization,
  useUpdateIntegrationSettings,
  useUpdateSecuritySettings,
} from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import {
  ModelProvidersList,
  type ProvidersDraft,
} from "./_parts/model-providers-list";

const LogArchiveRow = dynamic(() =>
  // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
  import("./_parts/log-archive-row.ee").then((m) => ({
    default: m.LogArchiveRow,
  })),
);

/**
 * LLM: who may call the LLM Proxy and what it serves, what logs keep, and
 * which model providers the deployment offers. Edited in place; the save bar
 * saves every changed setting.
 */
export default function NextLlmSettingsPage() {
  usePageTitle("LLM");
  const organization = useOrganization();
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title="LLM" />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        {organization.data ? (
          <LlmSettingsForm organization={organization.data} />
        ) : organization.isError ? (
          <LoadError
            title="Couldn't load LLM settings"
            error={organization.error}
            onRetry={() => void organization.refetch()}
          />
        ) : (
          <SectionStack>
            <Skeleton className="h-40 w-full" />
            <Skeleton className="h-28 w-full" />
            <Skeleton className="h-96 w-full" />
          </SectionStack>
        )}
      </div>
    </div>
  );
}

// === Internal helpers

type Organization = archestraApiTypes.GetOrganizationResponses["200"];

type Draft = {
  unauthenticated: boolean;
  blockUnpriced: boolean;
  autoRouting: boolean;
  keepMedia: boolean;
  archive: string;
  providers: ProvidersDraft;
};

/** What the save bar names each setting. */
const CHANGE_NAMES: Record<keyof Draft, string> = {
  unauthenticated: "Requests without a virtual key",
  blockUnpriced: "Unpriced models",
  autoRouting: "Auto routing",
  keepMedia: "Media in logs",
  archive: "Log archive",
  providers: "Model providers",
};

/** The picker value that stands for "don't archive". */
const NO_ARCHIVE = "none";

const UPDATE_ORGANIZATION: Permissions = { organizationSettings: ["update"] };
const UPDATE_LLM_PROXY: Permissions = { llmProxy: ["update"] };

function savedDraft({
  organization,
  autoRouting,
  archive,
}: {
  organization: Organization;
  autoRouting: AutoRoutingState | null | undefined;
  archive: LogArchiveStatus | null | undefined;
}): Draft {
  return {
    unauthenticated: organization.allowUnauthenticatedLlmProxyRequests ?? false,
    blockUnpriced: organization.blockUnpricedModels ?? false,
    autoRouting: autoRouting?.enabled ?? false,
    keepMedia: organization.keepMediaInLogs ?? false,
    archive: archive?.blobProviderId ?? NO_ARCHIVE,
    providers: toDraft(organization.modelProviderOverrides ?? null),
  };
}

function LlmSettingsForm({ organization }: { organization: Organization }) {
  const { data: canEditOrganization } = useHasPermissions(UPDATE_ORGANIZATION);
  const { data: canEditProxy } = useHasPermissions(UPDATE_LLM_PROXY);
  const enterpriseCoreActive = useEnterpriseFeature("core");
  const autoRoutingState = useAutoRoutingState();
  const archiveStatus = useLogArchive();
  const updateSecurity = useUpdateSecuritySettings(
    "LLM settings saved",
    "Couldn't save LLM settings",
  );
  const updateIntegrations = useUpdateIntegrationSettings(
    "Model providers saved",
    "Couldn't save model providers",
  );
  const updateArchive = useUpdateLogArchive();
  const updateAutoRouting = useUpdateAutoRoutingState();
  const saving =
    updateSecurity.isPending ||
    updateIntegrations.isPending ||
    updateArchive.isPending ||
    updateAutoRouting.isPending;

  const saved = savedDraft({
    organization,
    autoRouting: autoRoutingState.data,
    archive: archiveStatus.data,
  });
  // Only what was changed: a refetch updates the rest.
  const [edits, setEdits] = useState<Partial<Draft>>({});
  const draft: Draft = { ...saved, ...edits };
  const isChanged = (key: keyof Draft) =>
    key === "providers"
      ? JSON.stringify(draft.providers) !== JSON.stringify(saved.providers)
      : draft[key] !== saved[key];
  const changed = (Object.keys(CHANGE_NAMES) as (keyof Draft)[]).filter(
    isChanged,
  );
  const changes = changed.map((key) => CHANGE_NAMES[key]);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setEdits((current) => ({ ...current, [key]: value }));
  const setProvider = (
    provider: SupportedProvider,
    changes: Partial<DraftEntry>,
  ) =>
    set("providers", {
      ...draft.providers,
      [provider]: { ...draft.providers[provider], ...changes },
    });
  const orgLocked = canEditOrganization !== true || saving;
  const canSave = canEditOrganization === true || canEditProxy === true;

  const save = async () => {
    if (!canSave || changed.length === 0 || saving) return;
    // Each kind of setting has its own endpoint; a change that saves leaves
    // the draft, one that fails stays for another try.
    const done: (keyof Draft)[] = [];
    const run = async (keys: (keyof Draft)[], call: () => Promise<unknown>) => {
      if (!keys.some((key) => changed.includes(key))) return;
      try {
        if ((await call()) !== null) done.push(...keys);
      } catch {
        // The mutation says what went wrong.
      }
    };
    await run(["unauthenticated", "blockUnpriced", "keepMedia"], () =>
      updateSecurity.mutateAsync({
        ...(isChanged("unauthenticated")
          ? { allowUnauthenticatedLlmProxyRequests: draft.unauthenticated }
          : {}),
        ...(isChanged("blockUnpriced")
          ? { blockUnpricedModels: draft.blockUnpriced }
          : {}),
        ...(isChanged("keepMedia") ? { keepMediaInLogs: draft.keepMedia } : {}),
      }),
    );
    await run(["archive"], () =>
      updateArchive.mutateAsync(
        draft.archive === NO_ARCHIVE ? null : draft.archive,
      ),
    );
    await run(["autoRouting"], () =>
      updateAutoRouting.mutateAsync(draft.autoRouting),
    );
    await run(["providers"], () => {
      const next: ModelProviderOverrides = {};
      for (const provider of SupportedProviders) {
        next[provider] = toOverride(provider, draft.providers[provider]);
      }
      return updateIntegrations.mutateAsync({
        modelProviderOverrides: pruneIntegrationOverrides(next),
      });
    });
    setEdits((current) => {
      const rest = { ...current };
      for (const key of done) delete rest[key];
      return rest;
    });
  };

  return (
    <>
      <UnsavedPageGuard changes={changes} onSave={() => void save()} />
      <SectionStack>
        {canEditOrganization === false && (
          <Notice tone="info">
            Your role can't change organization settings.
          </Notice>
        )}
        <Section title="LLM Proxy">
          <RowList>
            <SettingRow
              title="Requests without a virtual key"
              description="Accepts requests that carry only a provider key, or none. They aren't tied to a user, so per-user limits and attribution don't apply, and keyless upstreams such as Ollama or vLLM become reachable by anyone who can reach the proxy."
              checked={draft.unauthenticated}
              disabled={orgLocked}
              onCheckedChange={(on) => set("unauthenticated", on)}
            />
            <SettingRow
              title="Block unpriced models"
              description={
                <span>
                  Refuses requests to models with no price instead of charging
                  the default estimate. Prices are set on{" "}
                  <Link
                    href="/llm/models"
                    className="text-link underline-offset-4 hover:underline"
                  >
                    Models
                  </Link>
                  .
                </span>
              }
              checked={draft.blockUnpriced}
              disabled={orgLocked}
              onCheckedChange={(on) => set("blockUnpriced", on)}
            />
            {autoRoutingState.data && (
              <SettingRow
                title="Auto routing"
                description={
                  <span>
                    Offers the organization&apos;s{" "}
                    <Link
                      href="/llm/auto-routing"
                      className="text-link underline-offset-4 hover:underline"
                    >
                      auto routers
                    </Link>{" "}
                    in model pickers and on the API. When off, chats and agents
                    on one run on its normal model.
                  </span>
                }
                checked={draft.autoRouting}
                disabled={canEditProxy !== true || saving}
                onCheckedChange={(on) => set("autoRouting", on)}
              />
            )}
          </RowList>
        </Section>
        <Section title="Logs">
          <RowList>
            <SettingRow
              title="Keep media in logs"
              description="Stores the images, audio and files in LLM and MCP calls, so Logs can show and play them. When off, new log rows mark where media was."
              checked={draft.keepMedia}
              disabled={orgLocked}
              onCheckedChange={(on) => set("keepMedia", on)}
            />
            <DisabledEnterpriseSection disabled={!enterpriseCoreActive}>
              <LogArchiveRow
                status={archiveStatus.data}
                value={draft.archive}
                noneValue={NO_ARCHIVE}
                disabled={orgLocked || !enterpriseCoreActive}
                onValueChange={(value) => set("archive", value)}
              />
            </DisabledEnterpriseSection>
          </RowList>
        </Section>
        <Section title="Model providers">
          <ModelProvidersList
            draft={draft.providers}
            disabled={orgLocked}
            onChange={setProvider}
          />
        </Section>
      </SectionStack>
      {canSave && (
        <SaveBar
          changes={changes}
          saving={saving}
          onDiscard={() => setEdits({})}
          onSave={() => void save()}
        />
      )}
    </>
  );
}

/** A setting that is on or off: its name and what it does, then a switch. */
function SettingRow({
  title,
  description,
  checked,
  disabled,
  onCheckedChange,
}: {
  title: string;
  description: ReactNode;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <RowListItem
      title={title}
      description={description}
      trailing={
        <Switch
          aria-label={title}
          checked={checked}
          disabled={disabled}
          onCheckedChange={onCheckedChange}
        />
      }
    />
  );
}
