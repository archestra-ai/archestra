// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import {
  ENVIRONMENT_DEPLOY_ACTIONS,
  ENVIRONMENT_DEPLOY_KINDS,
  environmentDeployGrantActions,
  environmentDeployKinds,
  grantsAudience,
  ORGANIZATION_WIDE_RESOURCES,
  type PermissionSubject,
  type ResourcePermissionAction,
  resourcePermissionPresetsFor,
  type ScopedResource,
  scopedResourceNouns,
} from "@archestra/shared";
import {
  AlertCircle,
  AlertTriangle,
  Bot,
  Building2,
  Info,
  KeyRound,
  Loader2,
  type LucideIcon,
  Shield,
  UserRound,
  UserStar,
  Users,
  X,
} from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useFieldArray, useForm } from "react-hook-form";
import {
  AccessAudienceAside,
  AccessAudienceHeader,
} from "@/components/audience-chip";
import {
  deployKindsSummary,
  ENVIRONMENT_USE_LEVEL,
  EnvironmentAccessSelect,
} from "@/components/environment-access-select";
import {
  ROW_SELECT_CLASS,
  RowList,
  RowListItem,
} from "@/components/kit/row-list";
import { Section } from "@/components/kit/section";
import { PermissionLevelSelect } from "@/components/permission-level-select";
import { PermissionsSettingsSection } from "@/components/permissions-settings-section";
import { QueryLoadError } from "@/components/query-load-error";
import {
  defaultAddedPreset,
  ResourceAccessAddField,
} from "@/components/resource-access-add-field";
import { presetDescription } from "@/components/resource-permission-descriptions";
import { getPermissionSafetyPreview } from "@/components/resource-permission-safety-preview";
import { SettingsLink } from "@/components/settings-link";
import { StandardDialog } from "@/components/standard-dialog";
import { TabbedDialogFooterSlot } from "@/components/tabbed-dialog-shell";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { DialogCancelButton } from "@/components/unsaved-changes-guard";
import { useMakeOwner } from "@/components/use-make-owner";
import { WizardFooter } from "@/components/wizard-footer";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { getListPermissionsHref } from "@/lib/resource-permissions-links";
import {
  type ResourcePermissions as Policy,
  useResourcePermissions,
  useUpdateResourcePermissions,
} from "@/lib/resource-permissions.query";
import { cn } from "@/lib/utils/tailwind";

/**
 * The permissions block is a list of people and rules, not another field. It
 * sits between ordinary inputs on most forms, so it takes the same rule the
 * other sections use to separate itself from the fields above and below.
 */
/** Marks the viewer's own row in a grant list. */
export function YouPill() {
  return (
    <span className="self-center rounded-full border px-1.5 text-[11px] leading-4 text-muted-foreground">
      You
    </span>
  );
}

export function PermissionsPanel({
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

export function ResourcePermissions({
  resource,
  scope,
  onDirtyChange,
  embedded = false,
  title,
  description,
  registerSave,
  standalone = false,
  layout = "default",
  lockedReason,
  memberView = false,
  hideAudience = false,
  variant = "default",
}: {
  resource: ScopedResource;
  scope: string;
  onDirtyChange?: (dirty: boolean) => void;
  embedded?: boolean;
  title?: string | null;
  description?: ReactNode;
  /**
   * Hands the host form a function that saves this policy. Providing it also
   * hides this section's own Save and Discard, because the host's footer
   * becomes the only place the edits are committed.
   */
  registerSave?: (save: (() => Promise<void>) | null) => void;
  /** The section is a pane of its own, so it draws no separating rule. */
  standalone?: boolean;
  layout?: "default" | "settings";
  /**
   * Why this object's access cannot be changed by anyone, shown in place of
   * the editor's controls. Unlike a viewer lacking permission, asking someone
   * with full access would not help.
   */
  lockedReason?: string;
  /**
   * The viewer manages only this one object (a member who owns it). They get
   * the list and the add field, without what they can do nothing about: the
   * access every admin holds, their own name restated beside "You", and a
   * Save button before there is anything to save.
   */
  memberView?: boolean;
  /**
   * Leaves out the "Who can use it" line. On a tab already named Permissions
   * the list itself says who can use the object.
   */
  hideAudience?: boolean;
  /** `kit`: the grant list and add row drawn with the kit's RowList (/next). */
  variant?: "default" | "kit";
}) {
  const policy = useResourcePermissions(resource, scope);
  if (policy.isPending)
    return (
      <div className="space-y-4">
        <output className="sr-only">Loading permissions…</output>
        {[0, 1].map((row) => (
          <div
            key={row}
            className="flex items-center justify-between py-3"
            aria-hidden="true"
          >
            <div className="space-y-2">
              <Skeleton className="h-4 w-32 motion-reduce:animate-none" />
              <Skeleton className="h-3 w-16 motion-reduce:animate-none" />
            </div>
            <Skeleton className="h-8 w-36 motion-reduce:animate-none" />
          </div>
        ))}
      </div>
    );
  if (policy.isError && !policy.data)
    return (
      <QueryLoadError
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
      embedded={embedded}
      title={title}
      description={description}
      registerSave={registerSave}
      standalone={standalone}
      layout={layout}
      lockedReason={lockedReason}
      memberView={memberView}
      hideAudience={hideAudience}
      variant={variant}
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

/** Shared by resource lists and the explanation of inherited access. */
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
  const [footerContainer, setFooterContainer] =
    useState<HTMLFieldSetElement | null>(null);
  // A lead such as a share link renders before the list loads, so it would
  // take the open-time focus and show a ring. Start on its wrapper instead,
  // as the dialog does without a lead; Tab still reaches its controls.
  const leadRef = useRef<HTMLDivElement>(null);
  const noun = scopedResourceNouns[resource];
  return (
    <StandardDialog
      open={open}
      initialFocusRef={lead ? leadRef : undefined}
      onOpenChange={onOpenChange}
      title={title ?? `Permissions for all ${resourcePluralNames[resource]}`}
      description={
        description ??
        (scope !== "*"
          ? `Choose who can access this ${noun} and what they can do.`
          : `Applies to every ${noun}, including other people’s and ones created later.` +
            (ORGANIZATION_WIDE_RESOURCES.has(resource)
              ? ""
              : " Individual permissions can add access, but can’t take away access granted here."))
      }
      isDirty={isDirty}
      className="w-[calc(100%-2rem)] max-h-[90dvh] sm:max-w-3xl"
      headerClassName="text-left [&_[data-slot=dialog-title]]:pr-6 [&_[data-slot=dialog-title]]:leading-snug"
      // The list starts with its own header, which reads as a heading
      // already. A full body inset above it just pushes the list down.
      bodyClassName="pt-2"
      footer={
        <fieldset
          ref={setFooterContainer}
          aria-label="Permission actions"
          className="flex min-w-0 w-full justify-end"
        >
          {!isDirty && <DialogCancelButton>Done</DialogCancelButton>}
        </fieldset>
      }
    >
      <ResourcePermissionsDialogContext.Provider value={{ footerContainer }}>
        {lead && (
          <div ref={leadRef} tabIndex={-1} className="outline-none">
            {lead}
          </div>
        )}
        {open && (
          // The dialog's own title and description already say whose access
          // this is, so the editor contributes only the list.
          <ResourcePermissions
            resource={resource}
            scope={scope}
            embedded
            title={null}
            description={null}
            onDirtyChange={setIsDirty}
          />
        )}
        {children}
      </ResourcePermissionsDialogContext.Provider>
    </StandardDialog>
  );
}

function PermissionsEditor({
  policy,
  refreshFailed,
  onRetry,
  onDirtyChange,
  embedded = false,
  title,
  description,
  registerSave,
  standalone = false,
  layout = "default",
  lockedReason,
  memberView = false,
  hideAudience = false,
  variant = "default",
}: {
  policy: Policy;
  refreshFailed: boolean;
  onRetry: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  embedded?: boolean;
  title?: string | null;
  description?: ReactNode;
  registerSave?: (save: (() => Promise<void>) | null) => void;
  standalone?: boolean;
  layout?: "default" | "settings";
  lockedReason?: string;
  memberView?: boolean;
  hideAudience?: boolean;
  variant?: "default" | "kit";
}) {
  const kit = variant === "kit";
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
  const inShell = shellFooter !== undefined;
  const footerContainer = dialog?.footerContainer ?? shellFooter;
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
        grants: values.grants.map(({ subject, actions }) => ({
          subject,
          actions,
        })),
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
      grants: values.grants.map(({ subject, actions }) => ({
        subject,
        actions,
      })),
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
  const Container = embedded ? "div" : "form";
  const noun = scopedResourceNouns[policy.resource];
  const explanation =
    description === undefined
      ? policy.scope === "*"
        ? `Applies to every ${scopedResourceNouns[policy.resource]}, including ones created later.`
        : null
      : description;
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
      variant={variant}
      onPick={(recipient) => {
        const preset = defaultAddedPreset(presetOptions);
        if (preset) append({ ...recipient, actions: preset.actions });
      }}
    />
  ) : null;
  // With a host form driving the save, this section contributes no actions of
  // its own. The host's footer already says there are unsaved changes.
  const actions =
    canManage && dirty && !registerSave ? (
      <div
        // A tabbed dialog hides its own buttons while this row owns its
        // footer, the way the all-permissions dialog swaps Done for it.
        data-section-actions=""
        className="flex w-full items-center justify-between gap-3 [&_button]:h-11 sm:[&_button]:h-8"
      >
        <span className="hidden text-xs text-muted-foreground sm:inline">
          Unsaved changes
        </span>
        <div className="ml-auto flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-label="Discard changes"
            disabled={mutation.isPending}
            onClick={reset}
          >
            <span>Discard</span>
          </Button>
          <Button
            // The bar is portaled out of the form, so it cannot submit it.
            type="button"
            size="sm"
            aria-label="Save permissions"
            onClick={() => void submit()}
            disabled={
              mutation.isPending || changedElsewhere || refreshFailed || blocked
            }
          >
            <span>{mutation.isPending ? "Saving…" : "Save"}</span>
          </Button>
        </div>
      </div>
    ) : null;
  // A detail page's own tab saves through the same sticky footer as the
  // page's Settings tab: one "Save changes", shown while you can edit and
  // enabled once something changed.
  const pageFooter =
    !embedded && footerContainer === undefined && !dialog && !registerSave;
  // Each grant's pieces, laid out below either as the app's grid list or as
  // the kit's row list.
  const grantRows = pinOwnerFirst(fields, policy.ownerId).map(
    ({ grant, index }) => {
      const isOwner =
        grant.subject.type === "user" && grant.subject.id === policy.ownerId;
      const isViewer =
        grant.subject.type === "user" && grant.subject.id === session?.user.id;
      const isSelf = memberView && isViewer;
      const SubjectIcon = subjectIcons[grant.subject.type];
      // The glyph names the kind, so the row needs no "User" or "Team" word
      // beside the name. The owner's glyph is a starred person instead of an
      // "Owner" word, named on hover.
      const glyph = (
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              className={cn(
                "flex shrink-0",
                // The brand colour marks the owner in the app's list; the
                // kit keeps brown for the one primary button.
                isOwner && !kit ? "text-primary" : "text-muted-foreground",
              )}
            >
              {isOwner ? (
                <UserStar
                  className={kit ? "size-4" : "size-3.5"}
                  aria-hidden="true"
                />
              ) : (
                <SubjectIcon
                  className={kit ? "size-4" : "size-3.5"}
                  aria-hidden="true"
                />
              )}
              {!isSelf && (
                <span className="sr-only">
                  {subjectLabels[grant.subject.type]}
                </span>
              )}
              {isOwner && <span className="sr-only">Owner</span>}
            </span>
          </TooltipTrigger>
          <TooltipContent>
            {isOwner
              ? `Owner · ${subjectLabels[grant.subject.type]}`
              : subjectLabels[grant.subject.type]}
          </TooltipContent>
        </Tooltip>
      );
      const ownerLevel =
        levelOptions.find(
          (option) =>
            option.value === presetFor(grant.actions, policy.resource),
        )?.label ?? actionSummary(grant.actions, policy.resource);
      const levelSelect =
        policy.resource === "environment" &&
        environmentLevelFor(grant.actions) !== "custom" ? (
          <EnvironmentAccessSelect
            rowKey={`${grant.subject.type}:${grant.subject.id}`}
            name={grant.name}
            level={environmentLevelFor(grant.actions)}
            options={levelOptionsFor(grant.subject)}
            onLevelChange={(level) => {
              const choice = levelOptions.find(
                (option) => option.value === level,
              );
              if (choice)
                update(index, {
                  ...grant,
                  actions: [...choice.actions],
                });
            }}
            kinds={environmentDeployKinds(grant.actions)}
            onKindsChange={(kinds) =>
              update(index, {
                ...grant,
                actions: environmentDeployGrantActions(kinds),
              })
            }
            grantableKinds={grantableDeployKinds}
            disabled={!canManage || mutation.isPending}
            open={accessOpenFor === `${grant.subject.type}:${grant.subject.id}`}
            onOpenChange={(open) =>
              setAccessOpenFor(
                open ? `${grant.subject.type}:${grant.subject.id}` : null,
              )
            }
          />
        ) : (
          <PermissionLevelSelect
            disabled={!canManage || mutation.isPending}
            value={presetFor(grant.actions, policy.resource)}
            onValueChange={(level) => {
              const choice = levelOptions.find(
                (option) => option.value === level,
              );
              if (choice)
                update(index, {
                  ...grant,
                  actions: [...choice.actions],
                });
            }}
            options={levelOptionsFor(grant.subject)}
            ariaLabel={`Permission for ${grant.name}`}
            title={actionDetail(grant.actions, policy.resource)}
            valueLabel={
              presetFor(grant.actions, policy.resource) === "custom"
                ? actionSummary(grant.actions, policy.resource)
                : undefined
            }
            extraOption={
              presetFor(grant.actions, policy.resource) === "custom"
                ? {
                    value: "custom",
                    label: actionSummary(grant.actions, policy.resource),
                  }
                : undefined
            }
            inline
            action={
              grant.subject.type === "user" && ownership.available
                ? {
                    label: "Make owner",
                    description: dirty
                      ? "Save your changes first."
                      : "Gets Full access. The current owner keeps Full access.",
                    disabled: dirty || ownership.isPending,
                    onSelect: () =>
                      setPendingOwner({
                        id: grant.subject.id,
                        name: grant.name,
                      }),
                  }
                : undefined
            }
            className={
              kit
                ? cn(
                    "h-8 min-h-8 max-w-full min-w-32 text-sm",
                    ROW_SELECT_CLASS,
                  )
                : "h-11 min-h-11 max-w-full text-[13px] sm:h-7 sm:min-h-7"
            }
          />
        );
      return {
        grant,
        index,
        isOwner,
        isViewer,
        isSelf,
        glyph,
        ownerLevel,
        levelSelect,
      };
    },
  );
  const removeDisabled = !canManage || mutation.isPending;
  const grantList = kit ? (
    <RowList
      empty="Nobody has access yet."
      add={addField}
      aria-label="People with access"
    >
      {grantRows.map(
        ({
          grant,
          index,
          isOwner,
          isViewer,
          isSelf,
          glyph,
          ownerLevel,
          levelSelect,
        }) => (
          <RowListItem
            key={grant.id}
            data-testid={isOwner ? "owner-grant" : undefined}
            pinned={isOwner}
            icon={glyph}
            title={
              <>
                {isSelf ? "You" : grant.name}
                {isViewer && !isSelf && (
                  <span className="font-normal text-muted-foreground">
                    {" "}
                    (you)
                  </span>
                )}
              </>
            }
            trailing={
              isOwner ? (
                // The owner always keeps their grant: handing the object on
                // is "Make owner" on another person's row. The remove slot
                // is held open so "Full access" starts where "Can use" does.
                // The same minimum width as the selects, so "Full access" starts
                // where "Can use" does.
                <span className="min-w-32 whitespace-nowrap border border-transparent pr-7 pl-2 text-muted-foreground">
                  {ownerLevel}
                </span>
              ) : (
                <div className="flex items-center">{levelSelect}</div>
              )
            }
            // Says why the row has no level select and no remove.
            description={isOwner ? "Owner, can't be removed" : undefined}
            holdRemove={isOwner}
            onRemove={isOwner ? undefined : () => remove(index)}
            removeLabel={`Remove direct access for ${grant.name}`}
            removeDisabled={removeDisabled}
          />
        ),
      )}
    </RowList>
  ) : (
    // On desktop, one grid aligns every row: the level column fits its widest
    // label, so labels line up and the remove button sits right beside them.
    <div className="divide-y divide-border/60 overflow-hidden rounded-lg border bg-card text-[13px] sm:grid sm:grid-cols-[minmax(0,1fr)_max-content_auto]">
      {fields.length === 0 && (
        <p className="col-span-full px-2.5 py-2.5 text-muted-foreground">
          Nobody has access yet.
        </p>
      )}
      {grantRows.map(
        ({
          grant,
          index,
          isOwner,
          isViewer,
          isSelf,
          glyph,
          ownerLevel,
          levelSelect,
        }) => (
          <div
            key={grant.id}
            data-testid={isOwner ? "owner-grant" : undefined}
            className={cn(
              "grid min-h-9 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-1 pr-1.5 pl-2.5 sm:col-span-full sm:grid-cols-subgrid",
              // The owner is pinned first and barely tinted, so the one row
              // nobody can edit reads as the list's anchor, not another grant.
              isOwner && "bg-muted/40",
            )}
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              {glyph}
              <span className="min-w-0 truncate">
                <span className="font-medium">
                  {isSelf ? "You" : grant.name}
                </span>
                {isViewer && !isSelf && (
                  <span className="text-muted-foreground"> (you)</span>
                )}
              </span>
            </div>
            {isOwner ? (
              // The owner always keeps their grant: handing the object on is
              // "Make owner" on another person's row, not an edit of this one.
              // Same inset as a level trigger, with the remove slot held
              // open, so "Full access" starts where "Can use" does.
              <>
                <span className="whitespace-nowrap border border-transparent px-2 text-muted-foreground">
                  {ownerLevel}
                </span>
                <span
                  aria-hidden="true"
                  className="size-11 shrink-0 sm:size-7"
                />
              </>
            ) : (
              <>
                {/* The trigger hugs its label, chevron right after it. */}
                <div className="flex items-center">{levelSelect}</div>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-11 shrink-0 text-muted-foreground sm:size-7"
                  disabled={removeDisabled}
                  aria-label={`Remove direct access for ${grant.name}`}
                  onClick={() => remove(index)}
                >
                  <X className="size-3.5" />
                </Button>
              </>
            )}
          </div>
        ),
      )}
      {addField && <div className="col-span-full p-1.5">{addField}</div>}
    </div>
  );
  // The access every admin holds reads as part of the heading, before the
  // grants it sits on top of, not as a footnote under the box.
  const accessRows = (
    <>
      {!kit && policy.scope !== "*" && !memberView && (
        <InheritedAccessNote
          resource={policy.resource}
          grants={policy.inheritedGrants}
          editable={!!canUpdateGlobal}
        />
      )}
      {grantList}
    </>
  );
  // On /next the block is a kit Section: the page's one heading style, with
  // the audience chip and lock beside the name and the admins' access under
  // it.
  const wrapInKitSection = (panel: ReactNode) =>
    kit && layout !== "settings" ? (
      <Section
        title={audienceHeader ? "Who can use it" : (title ?? "Who has access")}
        aside={
          audienceHeader && (
            <AccessAudienceAside
              audience={audienceHeader}
              lockedReason={lockReason}
              variant="kit"
            />
          )
        }
        description={
          policy.scope !== "*" &&
          !memberView && (
            <InheritedAccessNote
              resource={policy.resource}
              grants={policy.inheritedGrants}
              editable={!!canUpdateGlobal}
              variant="kit"
            />
          )
        }
      >
        {panel}
      </Section>
    ) : (
      panel
    );
  return (
    <>
      {wrapInKitSection(
        <Container
          onSubmit={embedded ? undefined : submit}
          className={embedded && !dialog ? undefined : "space-y-3"}
        >
          <PermissionsPanel
            embedded={embedded && !dialog}
            standalone={standalone || inShell || kit}
          >
            {/* With an audience header, the header carries this as a lock
              icon; the notice is only for blocks that show no header. */}
            {!canManage && !audienceHeader && (
              <InlineNotice variant="info">
                <Info />
                <span className="font-medium">
                  You can’t change permissions.
                </span>
                <InlineNoticeText>
                  {lockedReason ??
                    "Ask someone with full access to let you change permissions."}
                </InlineNoticeText>
              </InlineNotice>
            )}
            {!kit && layout !== "settings" && audienceHeader && (
              <AccessAudienceHeader
                audience={audienceHeader}
                lockedReason={lockReason}
              />
            )}
            {!kit && layout !== "settings" && !audience && title !== null && (
              <div className="min-w-0 space-y-1">
                <h2 className="text-sm font-semibold">
                  {title ?? "Who has access"}
                </h2>
                {explanation && (
                  <p className="max-w-prose text-xs text-muted-foreground">
                    {explanation}
                  </p>
                )}
              </div>
            )}
            {refreshFailed && (
              <InlineNotice
                variant="error"
                action={
                  <Button
                    type="button"
                    variant="link"
                    className="h-auto p-0"
                    onClick={onRetry}
                  >
                    <span>Retry</span>
                  </Button>
                }
              >
                <AlertCircle />
                <span className="font-medium">
                  Could not refresh permissions.
                </span>
                <InlineNoticeText>
                  {dirty
                    ? "Your draft is preserved. Retry before saving."
                    : "Showing the last loaded permissions. Retry to see current access."}
                </InlineNoticeText>
              </InlineNotice>
            )}
            {changedElsewhere && !mutation.isPending && (
              <InlineNotice
                action={
                  <Button
                    type="button"
                    variant="link"
                    className="h-auto p-0"
                    aria-label="Discard draft and reload"
                    onClick={reset}
                  >
                    <span>Reload</span>
                  </Button>
                }
              >
                <AlertTriangle />
                <span className="font-medium">Permissions changed.</span>
                <InlineNoticeText>
                  Someone else changed these permissions while you edited.
                </InlineNoticeText>
              </InlineNotice>
            )}

            {layout === "settings" ? (
              <PermissionsSettingsSection
                audience={audienceHeader}
                lockedReason={lockReason}
              >
                {accessRows}
              </PermissionsSettingsSection>
            ) : (
              accessRows
            )}

            {canManage &&
              dirty &&
              safety &&
              (blocked ? (
                policy.scope === "*" ? (
                  <InlineNotice variant="error" className="w-full">
                    <AlertTriangle />
                    <span className="font-medium">
                      Someone must keep Manage access.
                    </span>
                    <InlineNoticeText>
                      Give at least one recipient Full access, or a custom level
                      that includes Manage access.
                    </InlineNoticeText>
                  </InlineNotice>
                ) : (
                  <InlineNotice variant="error" className="w-full">
                    <AlertTriangle />
                    <span className="font-medium">
                      Someone must be able to change permissions.
                    </span>
                    <InlineNoticeText>
                      These changes would leave no one able to change
                      permissions. Give another recipient full access before
                      removing your own.
                    </InlineNoticeText>
                  </InlineNotice>
                )
              ) : safety.losesManagement && policy.scope === "*" ? (
                // Editing this list takes a role permission, not a grant here,
                // so the caller can always change it back.
                <InlineNotice className="w-full">
                  <AlertTriangle />
                  <span className="font-medium">
                    {safety.losesAccess
                      ? `You’ll lose access to ${resourcePluralNames[policy.resource]} that other people created.`
                      : `You won’t be able to edit or delete ${resourcePluralNames[policy.resource]} that other people created.`}
                  </span>
                  <InlineNoticeText>
                    You can change this list again at any time.
                  </InlineNoticeText>
                </InlineNotice>
              ) : safety.losesManagement ? (
                <InlineNotice>
                  <AlertTriangle />
                  <span className="font-medium">
                    {safety.losesAccess
                      ? "You’ll lose access."
                      : "You won’t be able to change permissions."}
                  </span>
                  <InlineNoticeText>
                    <span>
                      {safety.losesAccess
                        ? "You won’t be able to view or use these resources. "
                        : "You can still view these resources, but you won’t be able to change who has access. "}
                      {safety.losesAccess
                        ? `Ask ${safety.recovery} to give you access again.`
                        : `To change permissions again, ask ${safety.recovery}.`}
                    </span>
                  </InlineNoticeText>
                </InlineNotice>
              ) : null)}
            {pageFooter
              ? canManage &&
                (dirty || !memberView) && (
                  <WizardFooter className="border-t-0 sm:justify-end">
                    <Button
                      type="submit"
                      size="sm"
                      disabled={
                        !dirty ||
                        mutation.isPending ||
                        changedElsewhere ||
                        refreshFailed ||
                        blocked
                      }
                    >
                      {mutation.isPending ? (
                        <>
                          <Loader2 className="h-4 w-4 animate-spin" />
                          <span>Saving...</span>
                        </>
                      ) : (
                        <span>Save changes</span>
                      )}
                    </Button>
                  </WizardFooter>
                )
              : footerContainer === undefined
                ? actions && <div className="pt-1">{actions}</div>
                : footerContainer && createPortal(actions, footerContainer)}
          </PermissionsPanel>
        </Container>,
      )}
      <StandardDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        size="small"
        className="w-[calc(100%-2rem)] max-h-[90dvh]"
        headerClassName="text-left [&_[data-slot=dialog-title]]:pr-6 [&_[data-slot=dialog-title]]:leading-snug"
        footerClassName="[&_button]:min-h-11 sm:[&_button]:min-h-9"
        title={
          safety?.losesAccess
            ? "Give up your access?"
            : "Give up the ability to change permissions?"
        }
        description={
          safety?.losesAccess
            ? `You’re about to give up access for ${policy.scope === "*" ? `all ${resourcePluralNames[policy.resource]}` : `this ${noun}`}.`
            : `You can still view ${policy.scope === "*" ? `all ${resourcePluralNames[policy.resource]}` : `this ${noun}`}, but you won’t be able to change who has access.`
        }
        footer={
          <>
            <Button variant="outline" onClick={() => setConfirmOpen(false)}>
              Keep editing
            </Button>
            <Button
              disabled={
                mutation.isPending ||
                changedElsewhere ||
                refreshFailed ||
                blocked
              }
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
      >
        <p className="text-sm text-muted-foreground">
          {policy.scope === "*" ? (
            <span>You can change this list again at any time.</span>
          ) : (
            <>
              You won’t be able to undo this yourself.
              <span>
                {safety?.losesAccess
                  ? ` Ask ${safety?.recovery} to give you access again.`
                  : ` To change permissions again, ask ${safety?.recovery}.`}
              </span>
            </>
          )}
        </p>
      </StandardDialog>
      <StandardDialog
        open={pendingOwner !== null}
        onOpenChange={(open) => {
          if (!open) setPendingOwner(null);
        }}
        size="small"
        className="w-[calc(100%-2rem)] max-h-[90dvh]"
        headerClassName="text-left [&_[data-slot=dialog-title]]:pr-6 [&_[data-slot=dialog-title]]:leading-snug"
        footerClassName="[&_button]:min-h-11 sm:[&_button]:min-h-9"
        title={`Make ${pendingOwner?.name ?? ""} the owner?`}
        footer={
          <>
            <Button variant="outline" onClick={() => setPendingOwner(null)}>
              Cancel
            </Button>
            <Button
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
      >
        <p className="text-sm text-muted-foreground">
          {pendingOwner?.name} becomes the owner and gets Full access. The
          current owner keeps Full access. Other grants do not change.
        </p>
      </StandardDialog>
    </>
  );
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
  variant = "default",
}: {
  resource: ScopedResource;
  grants: ReadonlyArray<{
    name: string;
    subject: PermissionSubject;
    actions: ResourcePermissionAction[];
  }>;
  editable?: boolean;
  /** `kit`: plain text for a kit `Section`'s description, with a blue link. */
  variant?: "default" | "kit";
}) {
  if (grants.length === 0) return null;
  const kit = variant === "kit";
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
      className={kit ? undefined : "text-xs text-muted-foreground"}
      data-testid="inherited-access-note"
    >
      {sentences.join(" ")}
      {editable && listHref && (
        <>
          {" "}
          <SettingsLink
            href={listHref}
            className={
              kit
                ? "text-[color:var(--link,var(--primary))] underline-offset-2 hover:underline"
                : "underline underline-offset-2 hover:text-foreground"
            }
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
  footerContainer: HTMLElement | null;
} | null>(null);

function joinNames(names: string[]) {
  if (names.length < 2) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
