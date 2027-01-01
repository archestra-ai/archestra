// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import {
  ENVIRONMENT_DEPLOY_ACTIONS,
  ENVIRONMENT_DEPLOY_KINDS,
  environmentDeployGrantActions,
  environmentDeployKinds,
  grantsAudience,
  isPromotableGrant,
  type PermissionSubject,
  type ResourcePermissionAction,
  type ResourcePermissionGrant,
  type ResourcePromotion,
  resourcePermissionPresetsFor,
  type ScopedResource,
  scopedResourceNouns,
} from "@archestra/shared";
import {
  Bot,
  Building2,
  KeyRound,
  type LucideIcon,
  Shield,
  UserRound,
  UserStar,
  Users,
} from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useFieldArray, useForm } from "react-hook-form";
import { AccessLevelSelect } from "@/components/kit/access/access-level-select";
import { AccessAudienceAside } from "@/components/kit/access/audience-chip";
import {
  deployKindsSummary,
  ENVIRONMENT_USE_LEVEL,
  EnvironmentAccessSelect,
} from "@/components/kit/access/environment-access-select";
import { defaultAddedPreset } from "@/components/kit/access/permission-levels";
import { ResourceAccessAddField } from "@/components/kit/access/resource-access-add-field";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { Dialog } from "@/components/kit/dialog";
import { LoadError } from "@/components/kit/load-error";
import { Notice } from "@/components/kit/notice";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { SaveBar } from "@/components/kit/save-bar";
import { Section } from "@/components/kit/section";
import { SettingsLink } from "@/components/kit/settings-link";
import { Skeleton } from "@/components/kit/skeleton";
import { Tooltip } from "@/components/kit/tooltip";
import { presetDescription } from "@/components/resource-permission-descriptions";
import { getPermissionSafetyPreview } from "@/components/resource-permission-safety-preview";
import { TabbedDialogFooterSlot } from "@/components/tabbed-dialog-shell";
import { useMakeOwner } from "@/components/use-make-owner";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { getListPermissionsHref } from "@/lib/resource-permissions-links";
import {
  type ResourcePermissions as Policy,
  useResourcePermissions,
  useUpdateResourcePermissions,
} from "@/lib/resource-permissions.query";

/**
 * The Access editor: who can reach one object, or every object of a kind
 * (`scope="*"`), and at what level, plus "Add access". Built from the kit.
 *
 * It saves in one of four ways, whichever its host offers: the host's own
 * save (`registerSave`), the footer of `ResourcePermissionsDialog`, the
 * footer of a tabbed settings dialog, or else a kit `SaveBar` of its own.
 */
export function ResourcePermissions({
  resource,
  scope,
  onDirtyChange,
  title,
  registerSave,
  lockedReason,
  memberView = false,
  hideAudience = false,
}: {
  resource: ScopedResource;
  scope: string;
  onDirtyChange?: (dirty: boolean) => void;
  /**
   * The section's heading when no audience heading ("Who can use it")
   * shows. `null` leaves the heading out, where the host already names the
   * list (a dialog's title, a tab named Permissions).
   */
  title?: string | null;
  /**
   * Hands the host form a function that saves this policy. Providing it also
   * hides this section's own Save and Discard, because the host's save
   * becomes the only place the edits are committed.
   */
  registerSave?: (save: (() => Promise<void>) | null) => void;
  /**
   * Why this object's access cannot be changed by anyone, shown in place of
   * the editor's controls. Unlike a viewer lacking permission, asking someone
   * with full access would not help.
   */
  lockedReason?: string;
  /**
   * The viewer manages only this one object (a member who owns it). They get
   * the list and the add field, without what they can do nothing about: the
   * access every admin holds and their own name restated beside "You".
   */
  memberView?: boolean;
  /**
   * Leaves out the "Who can use it" heading. On a tab already named
   * Permissions the list itself says who can use the object.
   */
  hideAudience?: boolean;
}) {
  const policy = useResourcePermissions(resource, scope);
  if (policy.isPending)
    return (
      <div className="space-y-2" aria-busy="true">
        <output className="sr-only">Loading permissions…</output>
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    );
  if (policy.isError && !policy.data)
    return (
      <LoadError
        title="Could not load permissions"
        description="Your access may have changed. Retry to check your current permissions."
        error={policy.error}
        onRetry={() => void policy.refetch()}
      />
    );
  return (
    <PermissionsEditor
      key={`${resource}:${scope}`}
      policy={policy.data}
      refreshFailed={policy.isError}
      onRetry={() => void policy.refetch()}
      onDirtyChange={onDirtyChange}
      title={title}
      registerSave={registerSave}
      lockedReason={lockedReason}
      memberView={memberView}
      hideAudience={hideAudience}
    />
  );
}

/**
 * Whether an object's permissions show its audience chip (Personal,
 * Team-wide, Org-wide). A credential already has an audience of its own, the
 * person or organization that provides its value, and every credential
 * reaches members through the grants on all credentials, so a chip read off
 * its own grants alone would contradict both.
 */
export function showsAudience(resource: ScopedResource): boolean {
  // A team's grants say who manages the team. Who it reaches is its members.
  return resource !== "credential" && resource !== "team";
}

/**
 * The Access editor in a kit `Dialog`: page-wide permissions from a list
 * page's Permissions button, or one object's (a shared chat). Cancel and
 * Save at the foot while something changed, Done otherwise. Closing it
 * another way with changes asks first, in the same dialog.
 */
export function ResourcePermissionsDialog({
  resource,
  scope = "*",
  title,
  description,
  lead,
  children,
  open,
  onOpenChange,
}: {
  resource: ScopedResource;
  scope?: string;
  title?: string;
  description?: string;
  /** Shown above the access list, such as the shared object's link. */
  lead?: ReactNode;
  children?: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [isDirty, setIsDirty] = useState(false);
  const [confirmingClose, setConfirmingClose] = useState(false);
  const [saveSlot, setSaveSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) setConfirmingClose(false);
  }, [open]);
  const close = () => {
    setConfirmingClose(false);
    onOpenChange(false);
  };
  const noun = scopedResourceNouns[resource];
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) onOpenChange(true);
        else if (isDirty && !confirmingClose) setConfirmingClose(true);
        else close();
      }}
      size="lg"
      title={
        confirmingClose
          ? "Discard unsaved changes?"
          : (title ?? `Permissions for all ${resourcePluralNames[resource]}`)
      }
      description={
        confirmingClose
          ? undefined
          : (description ??
            (scope !== "*"
              ? `Choose who can access this ${noun} and what they can do.`
              : `Applies to every ${noun}, including other people’s and ones created later.`))
      }
      footer={
        confirmingClose ? (
          <>
            <Button type="button" onClick={() => setConfirmingClose(false)}>
              Keep editing
            </Button>
            <Button type="button" variant="destructive" onClick={close}>
              Discard
            </Button>
          </>
        ) : (
          <>
            <Button type="button" onClick={close}>
              {isDirty ? "Cancel" : "Done"}
            </Button>
            <span ref={setSaveSlot} className="contents" />
          </>
        )
      }
    >
      {confirmingClose && (
        <p className="text-sm text-muted-foreground">
          Your changes to who has access won’t be saved.
        </p>
      )}
      {/* Kept mounted while the close is confirmed, so Keep editing returns
          to the draft as it was. */}
      <div className={confirmingClose ? "hidden" : "space-y-4"}>
        <ResourcePermissionsDialogContext.Provider value={{ saveSlot }}>
          {lead}
          {open && (
            // The dialog's own title already says whose access this is, so
            // the editor needs no heading of its own.
            <ResourcePermissions
              resource={resource}
              scope={scope}
              title={null}
              onDirtyChange={setIsDirty}
            />
          )}
          {children}
        </ResourcePermissionsDialogContext.Provider>
      </div>
    </Dialog>
  );
}

function PermissionsEditor({
  policy,
  refreshFailed,
  onRetry,
  onDirtyChange,
  title,
  registerSave,
  lockedReason,
  memberView = false,
  hideAudience = false,
}: {
  policy: Policy;
  refreshFailed: boolean;
  onRetry: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  title?: string | null;
  registerSave?: (save: (() => Promise<void>) | null) => void;
  lockedReason?: string;
  memberView?: boolean;
  hideAudience?: boolean;
}) {
  const form = useForm<{ revision: number; grants: Policy["grants"] }>({
    defaultValues: { revision: policy.revision, grants: policy.grants },
  });
  const dirty = form.formState.isDirty;
  useEffect(() => {
    if (!dirty) {
      form.reset({ revision: policy.revision, grants: policy.grants });
    }
  }, [dirty, form, policy.revision, policy.grants]);
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);
  const { fields, append, remove, update } = useFieldArray({
    control: form.control,
    name: "grants",
  });
  const dialog = useContext(ResourcePermissionsDialogContext);
  // A tabbed settings dialog lends its footer, so Save sits beside its Cancel.
  const shellFooter = useContext(TabbedDialogFooterSlot);
  const { data: canUpdateGlobal } = useHasPermissions({
    accessPolicies: ["update"],
  });
  const { data: session } = useSession();
  const canManage =
    !lockedReason &&
    (policy.scope === "*"
      ? !!canUpdateGlobal
      : policy.effectiveActions.includes("manage-permissions"));
  const presets = resourcePermissionPresetsFor(policy.resource);
  // A level is offered only when the viewer holds every action in it.
  const canGrant = (actions: readonly ResourcePermissionAction[]) =>
    actions.every((action) => policy.effectiveActions.includes(action));
  // The kinds of object the viewer may let somebody deploy into an
  // environment: every kind for a holder of `use`.
  const grantableDeployKinds = ENVIRONMENT_DEPLOY_KINDS.filter((kind) =>
    canGrant([ENVIRONMENT_DEPLOY_ACTIONS[kind]]),
  );
  const presetLevelOptions = Object.entries(presets).map(([value, preset]) => ({
    value,
    label: preset.label,
    description: presetDescription(value, policy.resource),
    actions: preset.actions,
    disabled: !canGrant(preset.actions),
  }));
  // On an environment "Can use" is the level that deploys, and the kinds it
  // covers are chosen beneath it. A viewer who can hand on only some kinds
  // still offers it: choosing it grants the kinds they can.
  const levelOptions =
    policy.resource === "environment"
      ? presetLevelOptions.map((option) =>
          option.value !== ENVIRONMENT_USE_LEVEL || !option.disabled
            ? option
            : {
                ...option,
                actions: environmentDeployGrantActions(grantableDeployKinds),
                disabled:
                  !canGrant(["read"]) || grantableDeployKinds.length === 0,
              },
        )
      : presetLevelOptions;
  // A grant to everyone or a role makes the object org-wide. Without the
  // authority to do that, such a grant can stay, go lower, or go, but not up.
  const levelOptionsFor = (subject: PermissionSubject) => {
    if (
      policy.canShareOrganizationWide ||
      (subject.type !== "organization" && subject.type !== "role")
    )
      return levelOptions;
    const saved =
      policy.grants.find(
        (grant) =>
          grant.subject.type === subject.type &&
          grant.subject.id === subject.id,
      )?.actions ?? [];
    return levelOptions.map((option) => ({
      ...option,
      disabled:
        option.disabled ||
        !option.actions.every((action) => saved.includes(action)),
    }));
  };
  // Promoting it to everyone reaches as far as sharing it with them does, so
  // it takes the same authority; anyone may keep or lower what is saved.
  const promotionsBeyond = (
    subject: PermissionSubject,
  ): ResourcePromotion[] => {
    if (subject.type !== "organization" || policy.canShareOrganizationWide)
      return [];
    const saved = policy.grants.find(
      (grant) => grant.subject.type === "organization",
    )?.promotion;
    if (saved === "required") return [];
    return saved === "suggested" ? ["required"] : ["suggested", "required"];
  };
  const mutation = useUpdateResourcePermissions(policy.resource, policy.scope);
  // The recipient whose environment access list is open, as `type:id`.
  const [accessOpenFor, setAccessOpenFor] = useState<string | null>(null);
  const changedElsewhere = dirty && policy.revision !== form.watch("revision");
  const safety = getPermissionSafetyPreview({
    policy,
    grants: form.watch("grants"),
  });
  const blocked = dirty && safety?.blocked === true;
  const [confirmOpen, setConfirmOpen] = useState(false);
  const ownership = useMakeOwner({
    resource: policy.resource,
    scope: policy.scope,
    effectiveActions: policy.effectiveActions,
  });
  const [pendingOwner, setPendingOwner] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const reset = () =>
    form.reset({ revision: policy.revision, grants: policy.grants });
  const persist = (values: { revision: number; grants: Policy["grants"] }) => {
    mutation.mutate(
      {
        revision: values.revision,
        grants: values.grants.map(storedGrant),
      },
      {
        onSuccess: (saved) =>
          form.reset({ revision: saved.revision, grants: saved.grants }),
      },
    );
  };
  const submit = form.handleSubmit((values) => {
    if (blocked || changedElsewhere || refreshFailed) return;
    if (dirty && safety?.losesManagement) setConfirmOpen(true);
    else persist(values);
  });
  // A host form that submits this section along with its own fields needs to
  // flush the policy in its submit handler. Without it the section's edits
  // live only in this form and the host's save would drop them silently.
  const saveIfDirty = useCallback(async () => {
    if (!form.formState.isDirty) return;
    const values = form.getValues();
    const saved = await mutation.mutateAsync({
      revision: values.revision,
      grants: values.grants.map(storedGrant),
    });
    form.reset({ revision: saved.revision, grants: saved.grants });
  }, [form, mutation]);
  useEffect(() => {
    registerSave?.(saveIfDirty);
    return () => registerSave?.(null);
  }, [registerSave, saveIfDirty]);
  const draftGrants = form.watch("grants");
  // An object's own grants decide its audience. The organization-wide policy
  // has no audience of its own, so it shows no chip.
  const audience =
    policy.scope === "*" || !showsAudience(policy.resource)
      ? null
      : grantsAudience(draftGrants ?? []);
  const audienceHeader = hideAudience ? null : audience;
  const lockReason = canManage
    ? null
    : (lockedReason ??
      "Ask someone with full access to let you change permissions.");
  const noun = scopedResourceNouns[policy.resource];
  const presetOptions = Object.entries(presets).map(([value, preset]) => ({
    value,
    actions: [...preset.actions],
    disabled: !canGrant(preset.actions),
  }));
  const addField = canManage ? (
    <ResourceAccessAddField
      resource={policy.resource}
      scope={policy.scope}
      existingSubjects={fields.map((entry) => entry.subject)}
      disabled={mutation.isPending || !policy.effectiveActions.includes("read")}
      onPick={(recipient) => {
        const preset = defaultAddedPreset(presetOptions);
        if (preset) append({ ...recipient, actions: preset.actions });
      }}
    />
  ) : null;
  // Why Save can't go through yet. The notices in the editor say it too.
  const saveProblem = blocked
    ? "Someone must keep the ability to change permissions."
    : changedElsewhere
      ? "Someone else changed these permissions. Reload them first."
      : refreshFailed
        ? "Retry loading permissions first."
        : null;
  const saveDisabled =
    mutation.isPending || changedElsewhere || refreshFailed || blocked;
  const savable = canManage && dirty && !registerSave;
  // Where this editor's Save goes: the host's save, the permissions
  // dialog's footer, a tabbed dialog's footer, or a save bar of its own.
  let saveControls: ReactNode = null;
  if (savable && dialog) {
    saveControls =
      dialog.saveSlot &&
      createPortal(
        <Button
          type="button"
          variant="primary"
          disabled={saveDisabled}
          onClick={() => void submit()}
        >
          {mutation.isPending ? "Saving…" : "Save"}
        </Button>,
        dialog.saveSlot,
      );
  } else if (savable && shellFooter !== undefined) {
    saveControls =
      shellFooter &&
      createPortal(
        <div
          // A tabbed dialog hides its own buttons while this row owns its
          // footer.
          data-section-actions=""
          className="flex w-full flex-col-reverse gap-2 sm:flex-row sm:justify-end"
        >
          <Button
            type="button"
            variant="ghost"
            disabled={mutation.isPending}
            onClick={reset}
          >
            Discard
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={saveDisabled}
            onClick={() => void submit()}
          >
            {mutation.isPending ? "Saving…" : "Save"}
          </Button>
        </div>,
        shellFooter,
      );
  } else if (savable) {
    saveControls = (
      <SaveBar
        changes={["Permissions"]}
        problem={saveProblem}
        saving={mutation.isPending}
        onDiscard={reset}
        onSave={() => void submit()}
      />
    );
  }
  const removeDisabled = mutation.isPending;
  const rows = pinOwnerFirst(fields, policy.ownerId).map(({ grant, index }) => {
    const isOwner =
      grant.subject.type === "user" && grant.subject.id === policy.ownerId;
    const isViewer =
      grant.subject.type === "user" && grant.subject.id === session?.user.id;
    const isSelf = memberView && isViewer;
    const SubjectIcon = isOwner ? UserStar : subjectIcons[grant.subject.type];
    // The glyph names the kind, so the row needs no "User" or "Team" word
    // beside the name. The owner's glyph is a starred person instead of an
    // "Owner" word, named on hover.
    const glyph = (
      <Tooltip content={isOwner ? "Owner" : subjectLabels[grant.subject.type]}>
        <span className="flex shrink-0 text-muted-foreground">
          <SubjectIcon className="size-4" aria-hidden="true" />
          {!isSelf && (
            <span className="sr-only">{subjectLabels[grant.subject.type]}</span>
          )}
          {isOwner && <span className="sr-only">Owner</span>}
        </span>
      </Tooltip>
    );
    const preset = presetFor(grant.actions, policy.resource);
    const level =
      levelOptions.find((option) => option.value === preset)?.label ??
      actionSummary(grant.actions, policy.resource);
    const changeLevel = (value: string) => {
      const choice = levelOptions.find((option) => option.value === value);
      if (choice) update(index, { ...grant, actions: [...choice.actions] });
    };
    const rowKey = `${grant.subject.type}:${grant.subject.id}`;
    const levelSelect =
      policy.resource === "environment" &&
      environmentLevelFor(grant.actions) !== "custom" ? (
        <EnvironmentAccessSelect
          rowKey={rowKey}
          name={grant.name}
          level={environmentLevelFor(grant.actions)}
          options={levelOptionsFor(grant.subject)}
          onLevelChange={changeLevel}
          kinds={environmentDeployKinds(grant.actions)}
          onKindsChange={(kinds) =>
            update(index, {
              ...grant,
              actions: environmentDeployGrantActions(kinds),
            })
          }
          grantableKinds={grantableDeployKinds}
          disabled={!canManage || mutation.isPending}
          open={accessOpenFor === rowKey}
          onOpenChange={(open) => setAccessOpenFor(open ? rowKey : null)}
        />
      ) : (
        <AccessLevelSelect
          disabled={!canManage || mutation.isPending}
          value={preset}
          onValueChange={changeLevel}
          options={levelOptionsFor(grant.subject)}
          ariaLabel={`Permission for ${grant.name}`}
          custom={
            preset === "custom"
              ? {
                  value: "custom",
                  label: actionSummary(grant.actions, policy.resource),
                  detail: actionDetail(grant.actions, policy.resource),
                }
              : undefined
          }
          promotion={
            isPromotableGrant({ ...policy, subject: grant.subject })
              ? {
                  recipient:
                    grant.subject.type === "organization"
                      ? "everyone"
                      : grant.name,
                  value: grant.promotion,
                  disabled: promotionsBeyond(grant.subject),
                  onChange: (promotion) => {
                    const { promotion: _, ...rest } = grant;
                    update(index, promotion ? { ...rest, promotion } : rest);
                  },
                }
              : undefined
          }
          action={
            grant.subject.type === "user" && ownership.available
              ? {
                  label: "Make owner",
                  description: dirty
                    ? "Save your changes first."
                    : "Gets Full access. The current owner keeps Full access.",
                  disabled: dirty || ownership.isPending,
                  onSelect: () =>
                    setPendingOwner({ id: grant.subject.id, name: grant.name }),
                }
              : undefined
          }
        />
      );
    return (
      <RowListItem
        key={grant.id}
        data-testid={isOwner ? "owner-grant" : undefined}
        pinned={isOwner}
        icon={glyph}
        title={
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate">
              {isSelf ? "You" : grant.name}
              {isViewer && !isSelf && (
                <span className="font-normal text-muted-foreground">
                  {" "}
                  (you)
                </span>
              )}
            </span>
            {grant.promotion && (
              <Chip tone="muted">{promotionLabels[grant.promotion]}</Chip>
            )}
          </span>
        }
        trailing={
          isOwner || !canManage ? (
            // Someone who can't change access reads it as plain text, not as a
            // greyed-out control. The owner always keeps their grant: handing
            // the object on is "Make owner" on another person's row. The same
            // minimum width and inset as a level select, so "Full access"
            // starts where "Can use" does.
            <span className="min-w-32 border border-transparent pr-8 pl-2 whitespace-nowrap text-muted-foreground">
              {level}
            </span>
          ) : (
            levelSelect
          )
        }
        // Says why the row has no level select and no remove.
        description={
          isOwner ? "Owner, can't be removed" : recipientDetail(grant)
        }
        holdRemove={isOwner && canManage}
        onRemove={isOwner || !canManage ? undefined : () => remove(index)}
        removeLabel={`Remove direct access for ${grant.name}`}
        removeDisabled={removeDisabled}
      />
    );
  });
  const inheritedNote =
    policy.scope !== "*" && !memberView ? (
      <InheritedAccessNote
        resource={policy.resource}
        grants={policy.inheritedGrants}
        editable={!!canUpdateGlobal}
      />
    ) : null;
  const sectionTitle = audienceHeader
    ? accessSectionTitle(policy.resource)
    : title === null
      ? null
      : (title ?? "Who has access");
  const safetyNotice =
    canManage && dirty && safety ? (
      blocked ? (
        policy.scope === "*" ? (
          <Notice tone="error" title="Someone must keep Manage access.">
            Give at least one recipient Full access, or a custom level that
            includes Manage access.
          </Notice>
        ) : (
          <Notice
            tone="error"
            title="Someone must be able to change permissions."
          >
            Give another recipient full access before removing your own.
          </Notice>
        )
      ) : safety.losesManagement && policy.scope === "*" ? (
        // Editing this list takes a role permission, not a grant here, so
        // the caller can always change it back.
        <Notice
          tone="warning"
          title={
            safety.losesAccess
              ? `You’ll lose access to ${resourcePluralNames[policy.resource]} that other people created.`
              : `You won’t be able to edit or delete ${resourcePluralNames[policy.resource]} that other people created.`
          }
        >
          You can change this list again at any time.
        </Notice>
      ) : safety.losesManagement ? (
        <Notice
          tone="warning"
          title={
            safety.losesAccess
              ? "You’ll lose access."
              : "You won’t be able to change permissions."
          }
        >
          {safety.losesAccess
            ? `Ask ${safety.recovery} to give you access again.`
            : `To change permissions again, ask ${safety.recovery}.`}
        </Notice>
      ) : null
    ) : null;
  const body = (
    <div className="space-y-3">
      {/* With an audience heading the lock beside it says this. */}
      {!canManage && !audienceHeader && (
        <Notice tone="info" title="You can’t change permissions.">
          {lockReason}
        </Notice>
      )}
      {refreshFailed && (
        <Notice
          tone="error"
          title="Could not refresh permissions."
          action={
            <Button type="button" size="sm" onClick={onRetry}>
              Retry
            </Button>
          }
        >
          {dirty
            ? "Your draft is kept. Retry before saving."
            : "Showing the last loaded permissions."}
        </Notice>
      )}
      {changedElsewhere && !mutation.isPending && (
        <Notice
          tone="warning"
          title="Permissions changed."
          action={
            <Button
              type="button"
              size="sm"
              aria-label="Discard draft and reload"
              onClick={reset}
            >
              Reload
            </Button>
          }
        >
          Someone else changed these permissions while you edited.
        </Notice>
      )}
      {/* Without a heading, the access every admin holds sits above the
          grants it adds to. */}
      {sectionTitle === null && inheritedNote}
      <RowList
        aria-label="People with access"
        // An empty list is just its add row; the line is for a reader who
        // has no add row.
        empty={addField ? undefined : "Nobody has access yet."}
        add={addField}
      >
        {rows}
      </RowList>
      {safetyNotice}
      {saveControls}
    </div>
  );
  return (
    <>
      {sectionTitle === null ? (
        body
      ) : (
        <Section
          title={sectionTitle}
          aside={
            audienceHeader && (
              <AccessAudienceAside
                audience={audienceHeader}
                lockedReason={lockReason}
              />
            )
          }
          description={inheritedNote}
        >
          {body}
        </Section>
      )}
      <Dialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        hideClose
        title={
          safety?.losesAccess
            ? "Give up your access?"
            : "Give up the ability to change permissions?"
        }
        description={
          policy.scope === "*"
            ? "You can change this list again at any time."
            : safety?.losesAccess
              ? `Ask ${safety?.recovery} to give you access to this ${noun} again.`
              : `To change permissions again, ask ${safety?.recovery}.`
        }
        footer={
          <>
            <Button type="button" onClick={() => setConfirmOpen(false)}>
              Keep editing
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={saveDisabled}
              onClick={() => {
                setConfirmOpen(false);
                void form.handleSubmit(persist)();
              }}
            >
              {safety?.losesAccess
                ? "Save and give up access"
                : "Save changes anyway"}
            </Button>
          </>
        }
      />
      <Dialog
        open={pendingOwner !== null}
        onOpenChange={(open) => {
          if (!open) setPendingOwner(null);
        }}
        hideClose
        title={`Make ${pendingOwner?.name ?? ""} the owner?`}
        description={`${pendingOwner?.name ?? ""} gets Full access. The current owner keeps theirs.`}
        footer={
          <>
            <Button type="button" onClick={() => setPendingOwner(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={ownership.isPending}
              onClick={() => {
                if (!pendingOwner) return;
                void ownership
                  .makeOwner(pendingOwner.id)
                  .then(() => setPendingOwner(null))
                  // The mutation already reported the failure.
                  .catch(() => {});
              }}
            >
              {ownership.isPending ? "Saving…" : "Make owner"}
            </Button>
          </>
        }
      />
    </>
  );
}

/** What the access section is called: it also promotes what people list. */
export function accessSectionTitle(resource: ScopedResource): string {
  return isPromotableGrant({
    resource,
    subject: { type: "organization", id: "*" },
  })
    ? "Visibility and Promotion"
    : "Who can use it";
}

const promotionLabels: Record<ResourcePromotion, string> = {
  suggested: "Suggested",
  required: "Required",
};

/** A draft row as it is saved: without its name and what is shown under it. */
function storedGrant({
  subject,
  actions,
  promotion,
}: ResourcePermissionGrant): ResourcePermissionGrant {
  return { subject, actions, ...(promotion && { promotion }) };
}

function recipientDetail(grant: Policy["grants"][number]): string | undefined {
  if (grant.memberCount !== undefined)
    return `${grant.memberCount} ${grant.memberCount === 1 ? "person" : "people"}`;
  return grant.email;
}

/**
 * Pins the owner's grant first, keeping each grant's index in the form's
 * field array so the row's controls still edit the right entry.
 */
function pinOwnerFirst<T extends { subject: PermissionSubject }>(
  grants: T[],
  ownerId: string | null | undefined,
) {
  const isOwner = (grant: T) =>
    grant.subject.type === "user" && grant.subject.id === ownerId;
  return grants
    .map((grant, index) => ({ grant, index }))
    .sort((a, b) => Number(isOwner(b.grant)) - Number(isOwner(a.grant)));
}

export const subjectIcons: Record<PermissionSubject["type"], LucideIcon> = {
  user: UserRound,
  team: Users,
  serviceAccount: Bot,
  oauthClient: KeyRound,
  role: Shield,
  organization: Building2,
};

/**
 * Access every object of the type gives anyway, as plain muted text above the
 * grant list: "Admin and Platform Admin roles have Full access to every agent."
 * When `editable`, it links to the list page's Permissions dialog, where that
 * access is set.
 */
export function InheritedAccessNote({
  resource,
  grants,
  editable = false,
}: {
  resource: ScopedResource;
  grants: ReadonlyArray<{
    name: string;
    subject: PermissionSubject;
    actions: ResourcePermissionAction[];
  }>;
  editable?: boolean;
}) {
  if (grants.length === 0) return null;
  const byLevel = new Map<string, typeof grants>();
  for (const grant of grants) {
    const level = actionSummary(grant.actions, resource);
    byLevel.set(level, [...(byLevel.get(level) ?? []), grant]);
  }
  const noun = scopedResourceNouns[resource];
  const listHref = getListPermissionsHref(resource);
  const sentences = [...byLevel].map(([level, holders]) => {
    const names = joinNames(holders.map((holder) => holder.name));
    const allRoles = holders.every((holder) => holder.subject.type === "role");
    const who = allRoles
      ? `${names} ${holders.length > 1 ? "roles have" : "role has"}`
      : `${names} ${holders.length > 1 ? "have" : "has"}`;
    return `${who} ${level} to every ${noun}.`;
  });
  return (
    <p
      className="text-sm text-muted-foreground"
      data-testid="inherited-access-note"
    >
      {sentences.join(" ")}
      {editable && listHref && (
        <>
          {" "}
          <SettingsLink
            href={listHref}
            className="text-[color:var(--link,var(--primary))] underline-offset-2 hover:underline"
            fallback={null}
          >
            Edit access to every {noun}
          </SettingsLink>
        </>
      )}
    </p>
  );
}

/** @public - shared with initial-resource-permissions.tsx */
export function presetFor(
  actions: ResourcePermissionAction[],
  resource?: ScopedResource,
) {
  const preset = Object.entries(resourcePermissionPresetsFor(resource)).find(
    ([, candidate]) =>
      candidate.actions.length === actions.length &&
      candidate.actions.every((action) => actions.includes(action)),
  )?.[0];
  if (preset) return preset;
  return resource === "environment" && isLimitedDeployGrant(actions)
    ? LIMITED_DEPLOY_LEVEL
    : "custom";
}
/**
 * The level an environment grant shows. A grant narrowed to some kinds is
 * still "Can use": the kinds are chosen beneath that level, not beside it.
 */
function environmentLevelFor(actions: ResourcePermissionAction[]) {
  const preset = presetFor(actions, "environment");
  return preset === LIMITED_DEPLOY_LEVEL ? ENVIRONMENT_USE_LEVEL : preset;
}

/**
 * The preset label when the actions are one, otherwise the actions themselves.
 * A row states its access once: the picker carries it for a direct grant, this
 * carries it for a grant that is only being explained.
 */
export function actionSummary(
  actions: ResourcePermissionAction[],
  resource: ScopedResource,
) {
  const preset = presetFor(actions, resource);
  const choice = Object.entries(resourcePermissionPresetsFor(resource)).find(
    ([key]) => key === preset,
  )?.[1];
  if (choice) return choice.label;
  if (preset === LIMITED_DEPLOY_LEVEL)
    return `${resourcePermissionPresetsFor(resource)[ENVIRONMENT_USE_LEVEL]?.label ?? "Can use"} (${environmentDeployKinds(actions).length} of ${ENVIRONMENT_DEPLOY_KINDS.length} kinds)`;
  // A set that matches no preset gets one short word. Spelling out every
  // action here wrapped to three lines and pushed the row apart.
  return "Custom";
}

/** The full action list, for a tooltip beside the short "Custom" label. */
export function actionDetail(
  actions: ResourcePermissionAction[],
  resource: ScopedResource,
) {
  const preset = presetFor(actions, resource);
  if (preset === LIMITED_DEPLOY_LEVEL)
    return `Can deploy: ${deployKindsSummary(environmentDeployKinds(actions))}`;
  if (preset !== "custom") return undefined;
  return actions.map((action) => actionLabels[action]).join(", ");
}

// The environment level between "Can read" and "Can use". It is not a preset:
// its actions depend on the kinds chosen for the grant.
const LIMITED_DEPLOY_LEVEL = "limited";

/** Read plus the deploy action of some kinds, and nothing else. */
function isLimitedDeployGrant(actions: readonly ResourcePermissionAction[]) {
  const kinds = environmentDeployKinds(actions);
  return (
    kinds.length > 0 &&
    !actions.includes("use") &&
    actions.includes("read") &&
    actions.length === kinds.length + 1
  );
}

/** @public - shared with initial-resource-permissions.tsx */
export const subjectLabels: Record<PermissionSubject["type"], string> = {
  user: "User",
  team: "Team",
  serviceAccount: "Service account",
  oauthClient: "OAuth client",
  role: "Role",
  organization: "Organization",
};
const actionLabels: Record<ResourcePermissionAction, string> = {
  read: "Read",
  use: "Use",
  update: "Update",
  delete: "Delete",
  "manage-permissions": "Manage access",
  "configure-deployment-spec": "Configure deployment spec",
  configure: "Configure",
  "deploy-agent": "Deploy agents",
  "deploy-mcp-gateway": "Deploy MCP gateways",
  "deploy-mcp-registry": "Deploy MCP servers",
  "deploy-skill": "Deploy skills",
  "deploy-app": "Deploy MCP Apps",
  "deploy-knowledge-source": "Deploy knowledge connectors",
};

export const resourcePluralNames: Record<ScopedResource, string> = {
  conversation: "chat sessions",
  agentRun: "runtime sessions",
  agent: "agents",
  skill: "skills",
  app: "apps",
  llmModel: "models",
  mcpGateway: "MCP gateways",
  mcpRegistry: "MCP registry entries",
  project: "projects",
  plugin: "plugins",
  knowledgeBase: "knowledge bases",
  knowledgeConnector: "connectors",
  knowledgeFile: "files",
  llmVirtualKey: "virtual keys",
  llmProviderApiKey: "provider keys",
  externalAgent: "external agents",
  oauthClient: "OAuth clients",
  mcpOauthClient: "OAuth clients",
  llmOauthClient: "OAuth clients",
  environment: "environments",
  agentRuntime: "agent runtimes",
  log: "LLM and MCP logs",
  auditLog: "audit logs",
  serviceAccount: "service accounts",
  credential: "credentials",
  team: "teams",
};

const ResourcePermissionsDialogContext = createContext<{
  saveSlot: HTMLElement | null;
} | null>(null);

function joinNames(names: string[]) {
  if (names.length < 2) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
