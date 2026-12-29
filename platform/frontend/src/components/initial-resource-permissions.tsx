// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import {
  grantsAudience,
  type ResourcePermissionGrant,
  resourcePermissionPresets,
  resourcePermissionPresetsFor,
  type ScopedResource,
} from "@archestra/shared";
import { UserStar, X } from "lucide-react";
import type { ReactNode } from "react";
import { AccessAudienceAside } from "@/components/kit/access/audience-chip";
import { defaultAddedPreset } from "@/components/kit/access/permission-levels";
import { ResourceAccessAddField as KitResourceAccessAddField } from "@/components/kit/access/resource-access-add-field";
import {
  InheritedAccessNote,
  presetFor,
  showsAudience,
  subjectIcons,
  subjectLabels,
} from "@/components/kit/access/resource-permissions";
import {
  ROW_SELECT_CLASS,
  RowList,
  RowListItem,
} from "@/components/kit/row-list";
import { Section } from "@/components/kit/section";
import { PermissionLevelSelect } from "@/components/permission-level-select";
import {
  AccessAudienceHeader,
  PermissionsSettingsSection,
} from "@/components/permissions-settings-section";
import { ResourceAccessAddField } from "@/components/resource-access-add-field";
import { presetDescription } from "@/components/resource-permission-descriptions";
import { Button } from "@/components/ui/button";
import {
  useHasPermissions,
  useScopedCapabilities,
  useSession,
} from "@/lib/auth/auth.query";
import {
  type PermissionRecipient,
  useResourcePermissions,
} from "@/lib/resource-permissions.query";
import { cn } from "@/lib/utils/tailwind";

export type InitialPermissionGrant = ResourcePermissionGrant & { name: string };

/** Controlled fields: the owning wizard submits these with the resource. */
export function InitialResourcePermissions({
  resource,
  scope,
  grants,
  onChange,
  standalone,
  layout = "default",
  showAudience = true,
  variant = "default",
}: {
  resource: ScopedResource;
  scope?: string;
  grants: InitialPermissionGrant[];
  onChange: (grants: InitialPermissionGrant[]) => void;
  /** Set when the section is a tab pane of its own, not one field among many. */
  standalone?: boolean;
  /** Match the title-left, controls-right layout of settings forms. */
  layout?: "default" | "settings";
  /**
   * Off where the grants are additions to objects that already have their
   * own, so they say nothing about the result's audience.
   */
  showAudience?: boolean;
  /** `kit`: the grant list and add row drawn with the kit's RowList (/next). */
  variant?: "default" | "kit";
}) {
  // The author gets Full access to what they create, so every preset up to it
  // can be handed on. Anything above it (the MCP registry's deployment
  // access) the author can only grant if they already hold it everywhere.
  const presets = resourcePermissionPresetsFor(resource);
  const { data: capabilities } = useScopedCapabilities();
  const canGrantPreset = (actions: readonly string[]) =>
    actions.every(
      (action) =>
        (
          resourcePermissionPresets.manage.actions as readonly string[]
        ).includes(action) ||
        !!capabilities?.some(
          (grant) =>
            grant.resource === resource &&
            grant.action === action &&
            grant.scope === "*",
        ),
    );
  const levelOptions = Object.entries(presets).map(([value, preset]) => ({
    value,
    label: preset.label,
    description: presetDescription(value, resource),
    actions: preset.actions,
    disabled: !canGrantPreset(preset.actions),
  }));
  const audience = grantsAudience(grants);
  const audienceShown = showAudience && showsAudience(resource);
  // The author gets a Full access grant when the object is created, so the
  // form lists it the way the object's own policy will. Bulk additions to
  // existing objects create nothing, so they have no author row.
  const { data: session } = useSession();
  const author = showAudience ? session?.user : undefined;
  // Organization-wide grants reach this object the moment it exists, so the
  // create form names them the way the edit form does.
  const { data: canReadGlobal } = useHasPermissions({
    accessPolicies: ["read"],
  });
  const organizationPolicy = useResourcePermissions(
    resource,
    "*",
    !!canReadGlobal,
  );
  const existingSubjects = [
    ...grants.map((grant) => grant.subject),
    ...(author ? [{ type: "user" as const, id: author.id }] : []),
  ];
  const addGrant = (recipient: PermissionRecipient) => {
    const preset = defaultAddedPreset(levelOptions);
    if (preset)
      onChange([...grants, { ...recipient, actions: [...preset.actions] }]);
  };
  const setLevel = (index: number, value: string) => {
    const preset = presets[value];
    if (!preset) return;
    onChange(
      grants.map((entry, entryIndex) =>
        entryIndex === index
          ? { ...entry, actions: [...preset.actions] }
          : entry,
      ),
    );
  };
  const removeGrant = (index: number) =>
    onChange(grants.filter((_, entryIndex) => entryIndex !== index));
  const grantList =
    variant === "kit" ? (
      <RowList
        aria-label="People with access"
        add={
          <KitResourceAccessAddField
            resource={resource}
            scope={scope}
            existingSubjects={existingSubjects}
            onPick={addGrant}
          />
        }
      >
        {author && (
          <RowListItem
            data-testid="author-grant"
            pinned
            // The author becomes the owner: the same starred glyph and
            // "(you)" the saved key's list shows.
            icon={
              <span className="flex">
                <UserStar aria-hidden="true" />
                <span className="sr-only">Owner</span>
              </span>
            }
            title={
              <>
                {author.name || author.email}
                <span className="font-normal text-muted-foreground">
                  {" "}
                  (you)
                </span>
              </>
            }
            description="Owner, can't be removed"
            trailing={
              // The same minimum width as the selects, so the levels line up.
              <span className="min-w-32 whitespace-nowrap border border-transparent pr-7 pl-2 text-muted-foreground">
                {resourcePermissionPresets.manage.label}
              </span>
            }
            holdRemove
          />
        )}
        {grants.map((grant, index) => {
          const SubjectIcon = subjectIcons[grant.subject.type];
          return (
            <RowListItem
              key={`${grant.subject.type}:${grant.subject.id}`}
              icon={
                <span className="flex">
                  <SubjectIcon aria-hidden="true" />
                  <span className="sr-only">
                    {subjectLabels[grant.subject.type]}
                  </span>
                </span>
              }
              title={grant.name}
              trailing={
                <PermissionLevelSelect
                  value={presetFor(grant.actions, resource)}
                  onValueChange={(value) => setLevel(index, value)}
                  options={levelOptions}
                  ariaLabel={`Permission for ${grant.name}`}
                  inline
                  className={cn(
                    "h-8 min-h-8 min-w-32 text-sm",
                    ROW_SELECT_CLASS,
                  )}
                />
              }
              onRemove={() => removeGrant(index)}
              removeLabel={`Remove access for ${grant.name}`}
            />
          );
        })}
      </RowList>
    ) : (
      <div className="divide-y divide-border/60 overflow-hidden rounded-lg border bg-card text-[13px]">
        {author && (
          <div
            data-testid="author-grant"
            className="flex min-h-9 items-center gap-2 px-2.5 py-2 sm:py-0"
          >
            <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
              <span className="w-full break-words font-medium sm:w-auto">
                {author.name || author.email}
              </span>
              <span className="text-xs text-muted-foreground">
                {subjectLabels.user}
              </span>
              <YouPill />
            </div>
            {/* Lines up with the editable rows' level, beside the remove column. */}
            <span className="shrink-0 text-muted-foreground sm:px-2">
              {resourcePermissionPresets.manage.label}
            </span>
            <span className="hidden size-7 shrink-0 sm:block" />
          </div>
        )}
        {grants.map((grant, index) => (
          <div
            key={`${grant.subject.type}:${grant.subject.id}`}
            className="grid min-h-9 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 px-2.5 py-2 sm:flex sm:py-0"
          >
            <div className="col-span-2 flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
              <span className="min-w-0 max-w-full break-words font-medium">
                {grant.name}
              </span>
              <span className="text-xs text-muted-foreground">
                {subjectLabels[grant.subject.type]}
              </span>
            </div>
            <PermissionLevelSelect
              value={presetFor(grant.actions, resource)}
              onValueChange={(value) => {
                const preset = presets[value];
                if (!preset) return;
                onChange(
                  grants.map((entry, entryIndex) =>
                    entryIndex === index
                      ? { ...entry, actions: [...preset.actions] }
                      : entry,
                  ),
                );
              }}
              options={levelOptions}
              ariaLabel={`Permission for ${grant.name}`}
              inline
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="shrink-0 text-muted-foreground"
              aria-label={`Remove access for ${grant.name}`}
              onClick={() =>
                onChange(grants.filter((_, entryIndex) => entryIndex !== index))
              }
            >
              <X className="size-3.5" />
            </Button>
          </div>
        ))}
        <div className="p-1.5">
          <ResourceAccessAddField
            resource={resource}
            scope={scope}
            existingSubjects={[
              ...grants.map((grant) => grant.subject),
              ...(author ? [{ type: "user" as const, id: author.id }] : []),
            ]}
            onPick={(recipient) => {
              const preset = defaultAddedPreset(levelOptions);
              if (preset)
                onChange([
                  ...grants,
                  { ...recipient, actions: [...preset.actions] },
                ]);
            }}
          />
        </div>
      </div>
    );
  const accessRows = (
    <>
      {grantList}
      <InheritedAccessNote
        resource={resource}
        grants={organizationPolicy.data?.grants ?? []}
      />
    </>
  );
  // On /next the block is a kit Section, like the saved object's.
  if (variant === "kit" && layout !== "settings")
    return (
      <Section
        title="Who can use it"
        aside={audienceShown && <AccessAudienceAside audience={audience} />}
        description={
          <InheritedAccessNote
            resource={resource}
            grants={organizationPolicy.data?.grants ?? []}
          />
        }
      >
        {grantList}
      </Section>
    );
  return (
    <>
      {layout === "settings" ? (
        <PermissionsSettingsSection audience={audienceShown ? audience : null}>
          {accessRows}
        </PermissionsSettingsSection>
      ) : (
        <PermissionsPanel embedded standalone={standalone}>
          {audienceShown && <AccessAudienceHeader audience={audience} />}
          {showAudience && !audienceShown && (
            <h2 className="text-sm font-semibold">Permissions</h2>
          )}
          {accessRows}
        </PermissionsPanel>
      )}
    </>
  );
}

/** Marks the viewer's own row in a grant list. */
function YouPill() {
  return (
    <span className="self-center rounded-full border px-1.5 text-[11px] leading-4 text-muted-foreground">
      You
    </span>
  );
}

function PermissionsPanel({
  children,
  embedded,
  standalone,
}: {
  children: ReactNode;
  embedded: boolean;
  /** The section fills its container, so it needs no space above it. */
  standalone?: boolean;
}) {
  if (!embedded) return <>{children}</>;
  if (standalone) return <section className="space-y-2">{children}</section>;
  return <section className="space-y-2 pt-2">{children}</section>;
}
