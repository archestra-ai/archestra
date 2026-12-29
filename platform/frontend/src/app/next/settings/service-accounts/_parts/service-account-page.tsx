"use client";

import {
  Clock,
  MoreHorizontal,
  Pencil,
  Plus,
  Power,
  PowerOff,
  Trash2,
  UserRound,
} from "lucide-react";
import { useRef, useState } from "react";
import { AgentIconPicker } from "@/components/agent-icon-picker";
import {
  type ProfileLabel,
  ProfileLabels,
  type ProfileLabelsRef,
} from "@/components/agent-labels";
import { AgentSelector } from "@/components/agent-selector";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { FederatedCredentialsTab } from "@/components/federated-credentials-section";
// SPDX-SnippetEnd
import type { InitialPermissionGrant } from "@/components/initial-resource-permissions";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import { Field, Textarea } from "@/components/kit/field";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import { Notice } from "@/components/kit/notice";
import {
  PAGE_COLUMN_CLASS,
  PageBar,
  PageTitle,
  TitleInput,
} from "@/components/kit/page-header";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { Select } from "@/components/kit/select";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import { RemoteUserSelect } from "@/components/remote-user-select";
import { ResourceAccessSection } from "@/components/resource-access-section";
import { RoleAssignmentBlockedNotice } from "@/components/role-assignment-blocked-notice";
import { KitRoleSelect } from "@/components/roles/kit-role-select";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { useIacManagedLockReason } from "@/lib/hooks/use-iac-managed-lock";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { getAccountHealth } from "@/lib/service-account-status";
import {
  type ServiceAccountDetail,
  useCreateServiceAccount,
  useDeleteServiceAccount,
  useUpdateServiceAccount,
} from "@/lib/service-account.query";
import { useAssignableTeams, useTeam } from "@/lib/teams/team.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { formatRoleName } from "@/lib/utils/role";
import { cn } from "@/lib/utils/tailwind";
import { ApiKeysTab } from "./api-keys-tab";
import { SERVICE_ACCOUNTS_HREF, serviceAccountHref } from "./links";
import { AccountHealthChip } from "./status-chips";

type Tab = "overview" | "api-keys" | "federated-credentials";

/**
 * One page for a service account, the same while it is created and once it
 * exists. Every section is edited in place, and one bar at the bottom saves
 * them together. A saved account also has its API keys and federated
 * credentials, each on a tab of its own.
 */
export function ServiceAccountPage({
  account,
}: {
  /** The saved account; omitted on the New page. */
  account?: ServiceAccountDetail;
}) {
  const isNew = !account;
  const router = useRouter();
  const searchParams = useSearchParams();
  const tabParam = searchParams.get("tab");
  const tab: Tab =
    !isNew && (tabParam === "api-keys" || tabParam === "federated-credentials")
      ? tabParam
      : "overview";
  const { data: canUpdateAny } = useHasPermissions(
    { serviceAccount: ["update"] },
    account?.id,
  );
  const { data: canDelete } = useHasPermissions(
    { serviceAccount: ["delete"] },
    account?.id,
  );
  // An account managed as code changes only through that code.
  const lockedReason = useIacManagedLockReason(account?.labels);
  const editable = isNew || (canUpdateAny === true && !lockedReason);
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  const federationAvailable = useEnterpriseFeature("core");
  // SPDX-SnippetEnd

  // ===== The draft: only what was changed, over what is saved =====
  const saved = savedDraft(account);
  const [edits, setEdits] = useState<Partial<Draft>>({});
  const draft: Draft = { ...saved, ...edits };
  const patch = (next: Partial<Draft>) => {
    if (editable) setEdits((current) => ({ ...current, ...next }));
  };
  const [grants, setGrants] = useState<InitialPermissionGrant[]>([]);
  const [permissionsDirty, setPermissionsDirty] = useState(false);
  const permissionsSave = useRef<(() => Promise<void>) | null>(null);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  const [labelsOpen, setLabelsOpen] = useState(saved.labels.length > 0);
  // Bumped by Discard and Save, so the parts that keep their own edits
  // (access, labels) start over from what is saved.
  const [revision, setRevision] = useState(0);
  const [tried, setTried] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const renameRequested = useRef(false);

  const changed = (field: keyof Draft) =>
    JSON.stringify(draft[field]) !== JSON.stringify(saved[field]);
  const changes = isNew
    ? []
    : [
        ...(changed("name") || changed("icon") ? ["Name"] : []),
        ...(changed("description") ? ["Description"] : []),
        ...(changed("role") ? ["Roles"] : []),
        ...(changed("teamId") ? ["Team"] : []),
        ...(changed("onBehalfOfUserId") || changed("onBehalfOfAgentIds")
          ? ["Act on behalf of"]
          : []),
        ...(changed("labels") ? ["Labels"] : []),
        ...(permissionsDirty ? ["Permissions"] : []),
      ];
  const onBehalfOf = toOnBehalfOf(
    draft.onBehalfOfUserId,
    draft.onBehalfOfAgentIds,
  );
  const nameProblem = draft.name.trim() ? null : "Enter a name.";
  const onBehalfOfProblem =
    onBehalfOf === undefined ? "Choose at least one agent." : null;
  const problem = nameProblem ?? onBehalfOfProblem;

  const create = useCreateServiceAccount();
  const update = useUpdateServiceAccount();
  const remove = useDeleteServiceAccount();
  const mutationError = isNew ? create.error : update.error;
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const handleCreate = async () => {
    setTried(true);
    if (problem || create.isPending) return;
    const labels = labelsRef.current?.saveUnsavedLabel() ?? draft.labels;
    const created = await create
      .mutateAsync({
        name: draft.name.trim(),
        description: draft.description.trim() || null,
        icon: draft.icon,
        role: draft.role,
        ...(draft.teamId ? { teamId: draft.teamId } : {}),
        ...(labels.length > 0 ? { labels } : {}),
        ...(onBehalfOf ? { onBehalfOf } : {}),
        ...(grants.length > 0
          ? {
              initialGrants: grants.map(({ subject, actions }) => ({
                subject,
                actions,
              })),
            }
          : {}),
      })
      // A refused role is explained beside the roles; anything else toasts.
      .catch(() => null);
    if (!created) return;
    // Its keys come next.
    router.push(serviceAccountHref(created.id, "api-keys"));
  };

  const handleSave = async () => {
    setTried(true);
    if (!account || problem || saving || changes.length === 0) return;
    setSaving(true);
    try {
      const fieldsChanged = changes.some((change) => change !== "Permissions");
      if (fieldsChanged) {
        const labels = labelsRef.current?.saveUnsavedLabel() ?? draft.labels;
        const updated = await update
          .mutateAsync({
            id: account.id,
            body: {
              name: draft.name.trim(),
              description: draft.description.trim() || null,
              icon: draft.icon,
              role: draft.role,
              // Only when changed: linking is checked against team admin
              // rights, which someone editing just the name may not hold.
              ...(changed("teamId") ? { teamId: draft.teamId } : {}),
              labels,
              // SPDX-SnippetBegin
              // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
              // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
              // Only when changed, so saving other fields keeps an approval.
              ...(changed("onBehalfOfUserId") || changed("onBehalfOfAgentIds")
                ? { onBehalfOf: onBehalfOf ?? null }
                : {}),
              // SPDX-SnippetEnd
            },
          })
          // A refused role is explained beside the roles; others toast.
          .catch(() => null);
        if (!updated) return;
      }
      if (permissionsDirty && permissionsSave.current) {
        await permissionsSave.current();
      }
      setEdits({});
      setRevision((current) => current + 1);
      setPermissionsDirty(false);
      setTried(false);
    } catch {
      // The request's own toast says what failed; the edits stay.
    } finally {
      setSaving(false);
    }
  };
  const discard = () => {
    setEdits({});
    setRevision((current) => current + 1);
    setPermissionsDirty(false);
    setTried(false);
    update.reset();
  };

  const health = account ? getAccountHealth(account) : null;
  const refusal =
    lockedReason ??
    (canUpdateAny === false ? "Your role can't change this account" : null);
  const tabs = account
    ? {
        "aria-label": account.name,
        value: tab,
        items: [
          {
            value: "overview",
            label: "Overview",
            href: serviceAccountHref(account.id),
          },
          {
            value: "api-keys",
            label: "API keys",
            count: account.tokens.length,
            href: serviceAccountHref(account.id, "api-keys"),
          },
          {
            value: "federated-credentials",
            label: "Federated credentials",
            href: serviceAccountHref(account.id, "federated-credentials"),
          },
        ],
      }
    : undefined;

  const [createKeyOpen, setCreateKeyOpen] = useState(false);
  const [addCredentialOpen, setAddCredentialOpen] = useState(false);
  const tabAction =
    tab === "api-keys" ? (
      <Button
        type="button"
        variant="primary"
        aria-disabled={!!refusal || undefined}
        onClick={() => {
          if (!refusal) setCreateKeyOpen(true);
        }}
      >
        <Plus aria-hidden />
        Create API key
      </Button>
    ) : tab === "federated-credentials" && federationAvailable ? (
      <Button
        type="button"
        variant="primary"
        aria-disabled={!!refusal || undefined}
        onClick={() => {
          if (!refusal) setAddCredentialOpen(true);
        }}
      >
        <Plus aria-hidden />
        Add credential
      </Button>
    ) : null;

  return (
    <>
      <PageBar
        back={{ label: "Service accounts", href: SERVICE_ACCOUNTS_HREF }}
        tabs={tabs}
        actions={
          account && (
            <>
              {tabAction}
              <Menu>
                <MenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    icon
                    aria-label="More actions"
                  >
                    <MoreHorizontal />
                  </Button>
                </MenuTrigger>
                <MenuContent
                  align="end"
                  onCloseAutoFocus={(event) => {
                    if (!renameRequested.current) return;
                    renameRequested.current = false;
                    event.preventDefault();
                    nameInput.current?.focus();
                    nameInput.current?.select();
                  }}
                >
                  {tab === "overview" && (
                    <MenuItem
                      icon={<Pencil />}
                      reason={refusal}
                      onSelect={() => {
                        renameRequested.current = true;
                      }}
                    >
                      Rename
                    </MenuItem>
                  )}
                  <MenuItem
                    icon={account.disabled ? <Power /> : <PowerOff />}
                    reason={refusal}
                    onSelect={() =>
                      update.mutate({
                        id: account.id,
                        body: { disabled: !account.disabled },
                      })
                    }
                  >
                    {account.disabled ? "Enable" : "Disable"}
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem
                    destructive
                    icon={<Trash2 />}
                    reason={
                      lockedReason ??
                      (canDelete === false
                        ? "Your role can't delete this account"
                        : null)
                    }
                    onSelect={() => setConfirmDelete(true)}
                  >
                    Delete
                  </MenuItem>
                </MenuContent>
              </Menu>
            </>
          )
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <UnsavedPageGuard
          changes={changes}
          onSave={() => void (isNew ? handleCreate() : handleSave())}
        />
        <PageTitle
          title={
            <div className="flex min-w-0 items-center gap-3">
              <AgentIconPicker
                value={draft.icon}
                onChange={(icon) => patch({ icon })}
                showLogos
                disabled={!editable || tab !== "overview"}
                className="size-10 shrink-0 rounded-md"
              />
              <div className="min-w-0 flex-1">
                {editable && tab === "overview" ? (
                  <TitleInput
                    ref={nameInput}
                    value={draft.name}
                    onChange={(name) => patch({ name })}
                    placeholder="Service account name"
                    invalid={tried && !!nameProblem}
                  />
                ) : (
                  <h1 className="truncate text-2xl leading-8 font-medium text-strong">
                    {account?.name}
                  </h1>
                )}
              </div>
            </div>
          }
          error={tried ? nameProblem : null}
          chips={
            account &&
            health && (
              <>
                <AccountHealthChip health={health} showActive />
                {/* SPDX-SnippetBegin
                    SPDX-SnippetCopyrightText: 2026 Archestra Inc.
                    SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */}
                {account.onBehalfOf && (
                  <Chip
                    icon={<UserRound aria-hidden />}
                    tone={
                      account.onBehalfOf.status === "paused"
                        ? "warning"
                        : "neutral"
                    }
                  >
                    {`Acts for ${account.onBehalfOf.userName ?? "a person"}, ${DELEGATION_LABELS[account.onBehalfOf.status]}`}
                  </Chip>
                )}
                {/* SPDX-SnippetEnd */}
                <Chip icon={<Clock aria-hidden />}>
                  {account.lastUsedAt
                    ? `Used ${formatRelativeTimeFromNow(account.lastUsedAt)}`
                    : "Never used"}
                </Chip>
                <Chip>
                  {`Created ${formatRelativeTimeFromNow(account.createdAt)}${
                    account.createdBy?.name || account.createdBy?.email
                      ? ` by ${account.createdBy.name || account.createdBy.email}`
                      : ""
                  }`}
                </Chip>
              </>
            )
          }
        />

        {tab === "overview" && (
          <>
            {account && refusal && (
              <div className="pt-8">
                <Notice tone="info" title="You can view this account">
                  {refusal}.
                </Notice>
              </div>
            )}
            <div className="pt-12 pb-16">
              <SectionStack>
                <Section title="Description">
                  <Card>
                    <Textarea
                      aria-label="Description"
                      value={draft.description}
                      onChange={(event) =>
                        patch({ description: event.target.value })
                      }
                      readOnly={!editable}
                      maxLength={1000}
                      placeholder="What this account is for, and who runs it"
                      rows={2}
                    />
                  </Card>
                </Section>

                <Section title="Roles">
                  <Card className="space-y-4">
                    <KitRoleSelect
                      aria-label="Roles"
                      value={draft.role}
                      disabled={!editable}
                      onValueChange={(role) => {
                        patch({ role });
                        create.reset();
                        update.reset();
                      }}
                    />
                    <RoleAssignmentBlockedNotice
                      error={mutationError}
                      name={{ role: formatRoleName(draft.role) }}
                    />
                  </Card>
                </Section>

                <Section title="Team">
                  <Card>
                    <TeamField
                      value={draft.teamId}
                      disabled={!editable}
                      onChange={(teamId) => patch({ teamId })}
                    />
                  </Card>
                </Section>

                {/* SPDX-SnippetBegin
                    SPDX-SnippetCopyrightText: 2026 Archestra Inc.
                    SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */}
                {federationAvailable && (
                  <Section
                    title="Act on behalf of"
                    error={tried ? onBehalfOfProblem : null}
                  >
                    <Card className="space-y-4">
                      <Field
                        label="Person"
                        hint="Agents run with their connections once they approve it."
                      >
                        <RemoteUserSelect
                          ariaLabel="Person"
                          size="sm"
                          value={draft.onBehalfOfUserId}
                          onValueChange={(userId) =>
                            patch({ onBehalfOfUserId: userId })
                          }
                          pinnedOption={{ value: "", label: "Nobody" }}
                          disabled={!editable}
                          className="w-full"
                        />
                      </Field>
                      {draft.onBehalfOfUserId && (
                        <Field label="Agents">
                          <AgentSelector
                            mode="multiple"
                            remote={{ filters: { excludeBuiltIn: true } }}
                            value={draft.onBehalfOfAgentIds}
                            onValueChange={(agentIds) =>
                              patch({ onBehalfOfAgentIds: agentIds })
                            }
                            placeholder="Choose agents"
                            disabled={!editable}
                            className="w-full"
                          />
                        </Field>
                      )}
                    </Card>
                  </Section>
                )}
                {/* SPDX-SnippetEnd */}

                {/* SPDX-SnippetBegin
                    SPDX-SnippetCopyrightText: 2026 Archestra Inc.
                    SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */}
                {account ? (
                  <ResourceAccessSection
                    key={`access-${revision}`}
                    resource="serviceAccount"
                    id={account.id}
                    labels={account.labels}
                    registerSave={(save) => {
                      permissionsSave.current = save;
                    }}
                    onDirtyChange={setPermissionsDirty}
                    variant="kit"
                  />
                ) : (
                  <ResourceAccessSection
                    resource="serviceAccount"
                    grants={grants}
                    onGrantsChange={setGrants}
                    variant="kit"
                  />
                )}
                {/* SPDX-SnippetEnd */}

                <Section
                  title="Labels"
                  action="Add label"
                  open={labelsOpen || draft.labels.length > 0}
                  onOpen={() => {
                    if (editable) setLabelsOpen(true);
                  }}
                >
                  <Card>
                    <ProfileLabels
                      key={`labels-${revision}`}
                      ref={labelsRef}
                      showLabel={false}
                      labels={draft.labels}
                      onLabelsChange={(labels) => patch({ labels })}
                    />
                  </Card>
                </Section>
              </SectionStack>
            </div>

            {isNew ? (
              <SaveBar
                create={{
                  label: "Create service account",
                  cancelHref: SERVICE_ACCOUNTS_HREF,
                }}
                problem={tried ? problem : null}
                saving={create.isPending}
                onSave={() => void handleCreate()}
              />
            ) : (
              <SaveBar
                changes={changes}
                problem={tried ? problem : null}
                saving={saving}
                onDiscard={discard}
                onSave={() => void handleSave()}
              />
            )}
          </>
        )}

        {account && tab === "api-keys" && (
          <div className="pt-12 pb-16">
            <ApiKeysTab
              account={account}
              canUpdate={!refusal}
              createOpen={createKeyOpen}
              onCreateOpenChange={setCreateKeyOpen}
            />
          </div>
        )}

        {/* SPDX-SnippetBegin
            SPDX-SnippetCopyrightText: 2026 Archestra Inc.
            SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */}
        {account && tab === "federated-credentials" && (
          <div className="pt-12 pb-16">
            <FederatedCredentialsTab
              owner={{ kind: "serviceAccount", id: account.id }}
              canUpdate={!refusal}
              createOpen={addCredentialOpen}
              onCreateOpenChange={setAddCredentialOpen}
            />
          </div>
        )}
        {/* SPDX-SnippetEnd */}
      </div>

      {account && (
        <ConfirmDialog
          open={confirmDelete}
          onOpenChange={setConfirmDelete}
          title={`Delete ${account.name}?`}
          description="Its API keys stop working at once. To stop it and keep it, disable it instead."
          confirmLabel="Delete"
          pendingLabel="Deleting…"
          isPending={remove.isPending}
          onConfirm={() =>
            remove.mutate(account.id, {
              onSuccess: (deleted) => {
                if (deleted) router.push(SERVICE_ACCOUNTS_HREF);
              },
            })
          }
        />
      )}
    </>
  );
}

// === Internal helpers

type Draft = {
  name: string;
  icon: string | null;
  description: string;
  role: string;
  teamId: string | null;
  labels: ProfileLabel[];
  /** "" for nobody. */
  onBehalfOfUserId: string;
  onBehalfOfAgentIds: string[];
};

function savedDraft(account: ServiceAccountDetail | undefined): Draft {
  return {
    name: account?.name ?? "",
    icon: account?.icon ?? null,
    description: account?.description ?? "",
    role: account?.role ?? "member",
    teamId: account?.teamId ?? null,
    labels: account?.labels ?? [],
    onBehalfOfUserId: account?.onBehalfOf?.userId ?? "",
    onBehalfOfAgentIds: account?.onBehalfOf?.agentIds ?? [],
  };
}

/** The request body's `onBehalfOf`, null for nobody, undefined while incomplete. */
function toOnBehalfOf(userId: string, agentIds: string[]) {
  if (!userId) return null;
  return agentIds.length > 0 ? { userId, agentIds } : undefined;
}

const DELEGATION_LABELS = {
  active: "approved",
  pending_approval: "needs approval",
  paused: "paused",
} as const;

/**
 * The team the account belongs to: it can use what is shared with the team
 * and gets the roles the team passes down. Org team managers pick any team;
 * anyone else, the teams they belong to.
 */
function TeamField({
  value,
  disabled,
  onChange,
}: {
  value: string | null;
  disabled: boolean;
  onChange: (teamId: string | null) => void;
}) {
  const { data: canManageTeams } = useHasPermissions({ team: ["update"] });
  const { data: teams = [], isPending } = useAssignableTeams({
    isResourceAdmin: !!canManageTeams,
  });
  // A linked team outside the reader's own list still needs its name.
  const listed = !value || teams.some((team) => team.id === value);
  const { data: linked } = useTeam(listed ? undefined : value);
  const options = [
    { value: NO_TEAM, label: "No team" },
    ...(!listed && linked ? [{ value: linked.id, label: linked.name }] : []),
    ...teams.map((team) => ({ value: team.id, label: team.name })),
  ];
  return (
    <Select
      aria-label="Team"
      options={options}
      value={value ?? NO_TEAM}
      onValueChange={(next) => onChange(next === NO_TEAM ? null : next)}
      loading={isPending}
      searchPlaceholder="Search teams"
      disabled={disabled}
    />
  );
}

const NO_TEAM = "\u0000none";
