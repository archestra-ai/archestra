"use client";

import { DocsPage, grantsAudience } from "@archestra/shared";
import {
  Copy,
  History,
  MoreHorizontal,
  Pencil,
  Trash2,
  Waypoints,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { McpGatewayConnectInstructions } from "@/components/agent-connect-instructions";
import { AgentForm, type AgentFormFooterState } from "@/components/agent-form";
import { AgentIconPicker } from "@/components/agent-icon-picker";
import {
  agentAction,
  getAgentActionModel,
} from "@/components/agent-pages/agent-actions-model";
import { useAgentAccess } from "@/components/agent-pages/use-agent-access";
import { AgentVersionHistoryDialog } from "@/components/agent-version-history-dialog";
import { AudienceChip } from "@/components/audience-chip";
import { CloneAgentDialog } from "@/components/clone-agent-dialog";
import { ExternalDocsLink } from "@/components/external-docs-link";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { CopyButton } from "@/components/kit/copy-button";
import { ConfirmDialog } from "@/components/kit/dialog";
import { Disclosure } from "@/components/kit/disclosure";
import { Textarea } from "@/components/kit/field";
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
import { RecordStepper } from "@/components/kit/record-stepper";
import { CardRow, RowCard } from "@/components/kit/row-card";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import { ResourcePermissions } from "@/components/resource-permissions";
import {
  useDeleteProfile,
  type useProfile,
  useUpdateProfile,
} from "@/lib/agent.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { formatPermissionConstraint } from "@/lib/auth/auth.utils";
import { notYoursToChange } from "@/lib/design/resource-lexicon";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import { useEnvironments } from "@/lib/environment.query";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { useDefaultEnvironment } from "@/lib/organization.query";
import { useResourcePermissions } from "@/lib/resource-permissions.query";
import { cn } from "@/lib/utils/tailwind";
import { GATEWAYS_HREF, parseGatewaySection } from "./gateway-links";
import { type GatewayIdentity, identityChanges } from "./gateway.utils";
import { useGatewayNeighbours } from "./list-order";
import { useGatewayEndpoint } from "./use-gateway-endpoint";

export type Gateway = NonNullable<ReturnType<typeof useProfile>["data"]>;

type FormState = Pick<
  AgentFormFooterState,
  "formId" | "isSaving" | "isDirty" | "canSubmit"
>;

/** How long a form save may take to start before it counts as refused. */
const FORM_SAVE_START_MS = 1500;

/**
 * One page to read and change a gateway: its name, icon and description in
 * the header, then Connect, Who can use it and its settings (tools, labels,
 * environment, identity provider, headers), saved together from one bar.
 *
 * The settings are the shared gateway form, mounted without its name fields:
 * an edit save writes only the groups it mounts, so the header's fields and
 * the form never overwrite one another.
 */
export function GatewayPage({
  gateway,
  isGone,
  onDeleted,
}: {
  gateway: Gateway;
  /** Deleted elsewhere: the page stays up on the last copy it had. */
  isGone: boolean;
  onDeleted: () => void;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const access = useAgentAccess(gateway, "mcp_gateway");
  const { resource, canEdit, canModify, canUpdate, isBuiltIn, lockedReason } =
    access;
  const isLegacyProfile = gateway.agentType === "profile";
  const permissionResource = isLegacyProfile ? "agent" : "mcpGateway";
  const editable = canEdit && !isGone;
  const neighbours = useGatewayNeighbours(gateway.id);

  // ===== Header facts =====
  const savedPolicy = useResourcePermissions(permissionResource, gateway.id);
  const audience = savedPolicy.data
    ? grantsAudience(savedPolicy.data.grants)
    : null;
  const { data: environmentsData } = useEnvironments();
  const defaultEnvironment = useDefaultEnvironment();
  const environmentName = gateway.environmentId
    ? environmentsData?.environments.find(
        (environment) => environment.id === gateway.environmentId,
      )?.name
    : defaultEnvironment.name;

  // ===== Draft of the header's fields =====
  const [savedIdentity, setSavedIdentity] = useState<GatewayIdentity>(() =>
    identityOf(gateway),
  );
  const [draft, setDraft] = useState<GatewayIdentity>(savedIdentity);
  const patch = (next: Partial<GatewayIdentity>) =>
    setDraft((current) => ({ ...current, ...next }));
  const nameInput = useRef<HTMLInputElement>(null);
  const renameRequested = useRef(false);

  // ===== The settings form and the access list report up =====
  const [revision, setRevision] = useState(0);
  const [formState, setFormState] = useState<FormState | null>(null);
  const [permissionsDirty, setPermissionsDirty] = useState(false);
  const permissionsSave = useRef<(() => Promise<void>) | null>(null);
  const pendingFormSave = useRef<{
    resolve: (ok: boolean) => void;
    started: boolean;
  } | null>(null);
  const handleFormState = (state: FormState) => {
    setFormState(state);
    const pending = pendingFormSave.current;
    if (!pending) return;
    if (state.isSaving) pending.started = true;
    // The save ended without `onSaved`: the server refused it, and the form
    // says why next to the field.
    else if (pending.started) {
      window.setTimeout(() => {
        if (pendingFormSave.current !== pending) return;
        pendingFormSave.current = null;
        pending.resolve(false);
      }, 100);
    }
  };
  const submitForm = () =>
    new Promise<boolean>((resolve) => {
      const form = formState
        ? (document.getElementById(formState.formId) as HTMLFormElement | null)
        : null;
      if (!form) {
        resolve(false);
        return;
      }
      const pending = { resolve, started: false };
      pendingFormSave.current = pending;
      form.requestSubmit();
      // A form that did not start saving refused its own fields.
      window.setTimeout(() => {
        if (pendingFormSave.current !== pending || pending.started) return;
        pendingFormSave.current = null;
        resolve(false);
      }, FORM_SAVE_START_MS);
    });

  // ===== Save =====
  const update = useUpdateProfile();
  const [saving, setSaving] = useState(false);
  const [tried, setTried] = useState(false);
  const changes = [
    ...identityChanges(savedIdentity, draft),
    ...(formState?.isDirty ? ["Settings"] : []),
    ...(permissionsDirty ? ["Who can use it"] : []),
  ];
  const nameProblem = draft.name.trim() ? null : "Enter a name.";
  const formProblem =
    formState?.isDirty && !formState.canSubmit && !formState.isSaving
      ? "Fix the settings marked below."
      : null;
  const problem = nameProblem ?? formProblem;

  const handleSave = async () => {
    setTried(true);
    if (problem || saving || isGone) return;
    setSaving(true);
    try {
      if (formState?.isDirty) {
        const ok = await submitForm();
        if (!ok) return;
      }
      if (identityChanges(savedIdentity, draft).length > 0) {
        const next = {
          name: draft.name.trim(),
          icon: draft.icon,
          description: draft.description.trim(),
        };
        const updated = await update.mutateAsync({
          id: gateway.id,
          data: {
            name: next.name,
            icon: next.icon,
            description: next.description || null,
          },
        });
        const saved = updated ? identityOf(updated) : next;
        setSavedIdentity(saved);
        setDraft(saved);
      }
      if (permissionsDirty && permissionsSave.current) {
        await permissionsSave.current();
      }
      setTried(false);
    } catch {
      // The request's own toast says what failed; the edits stay.
    } finally {
      setSaving(false);
    }
  };
  const discard = () => {
    setDraft(savedIdentity);
    setRevision((current) => current + 1);
    setPermissionsDirty(false);
    setTried(false);
  };

  // ===== ?section= =====
  const rawSection = searchParams.get("section");
  const section = parseGatewaySection(rawSection);
  useEffect(() => {
    if (!rawSection) return;
    if (!section) {
      // A section this page has none of: drop it, so a reload or a copied
      // link does not keep asking for it.
      const next = new URLSearchParams(searchParams.toString());
      next.delete("section");
      const query = next.toString();
      router.replace(
        `${GATEWAYS_HREF}/${encodeURIComponent(gateway.id)}${query ? `?${query}` : ""}`,
        { scroll: false },
      );
      return;
    }
    document
      .getElementById(`gateway-${section}`)
      ?.scrollIntoView({ block: "start" });
  }, [rawSection, section, searchParams, router, gateway.id]);
  // `?openTools=true` (from "add tools to this gateway" links) opens the
  // tools picker. A gateway exposing every tool has nothing to pick.
  const openToolsCombobox =
    searchParams.get("openTools") === "true" && !gateway.accessAllTools;

  // ===== Actions =====
  const model = getAgentActionModel({ kind: "mcp_gateway", agent: gateway });
  const connect = agentAction(model, "connect");
  const { data: canRead } = useHasPermissions({ [resource]: ["read"] });
  const [cloning, setCloning] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const deleteGateway = useDeleteProfile();
  const refusal =
    lockedReason ??
    (isBuiltIn
      ? "Only an administrator can change a built-in MCP gateway"
      : !canUpdate
        ? formatPermissionConstraint({ [resource]: ["update"] })
        : notYoursToChange({ resource: "mcp_gateway", scope: gateway.scope }));
  const cloneReason = isBuiltIn
    ? "A built-in MCP gateway cannot be cloned"
    : access.canCreate
      ? undefined
      : formatPermissionConstraint({ [resource]: ["create"] });
  const historyReason = canRead
    ? undefined
    : formatPermissionConstraint({ [resource]: ["read"] });
  const deleteReason = gateway.isPersonalGateway
    ? "A personal MCP gateway is removed with its owner's account"
    : access.canDelete
      ? undefined
      : lockedReason
        ? lockedReason
        : isBuiltIn
          ? "A built-in MCP gateway cannot be deleted"
          : canModify
            ? formatPermissionConstraint({ [resource]: ["delete"] })
            : refusal;

  const endpoint = useGatewayEndpoint(gateway.slug ?? gateway.id);
  const [guideOpen, setGuideOpen] = useState(section === "connect");
  const builtInDocs = getFrontendDocsUrl(DocsPage.PlatformBuiltInSubagents);

  return (
    <>
      <PageBar
        back={{ label: "MCP Gateways", href: GATEWAYS_HREF }}
        actions={
          <>
            {neighbours && <RecordStepper {...neighbours} />}
            <Menu>
              <MenuTrigger asChild>
                <Button
                  variant="ghost"
                  icon
                  type="button"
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
                {!isBuiltIn && (
                  <MenuItem
                    icon={<Pencil />}
                    reason={editable ? undefined : refusal}
                    onSelect={() => {
                      renameRequested.current = true;
                    }}
                  >
                    Rename
                  </MenuItem>
                )}
                <MenuItem
                  icon={<Copy />}
                  reason={cloneReason}
                  onSelect={() => setCloning(true)}
                >
                  Clone
                </MenuItem>
                <MenuItem
                  icon={<History />}
                  reason={historyReason}
                  onSelect={() => setHistoryOpen(true)}
                >
                  Version history
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                  destructive
                  icon={<Trash2 />}
                  reason={isGone ? "Already deleted" : deleteReason}
                  onSelect={() => setConfirmDelete(true)}
                >
                  Delete
                </MenuItem>
              </MenuContent>
            </Menu>
          </>
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8 pb-16")}>
        <UnsavedPageGuard changes={changes} onSave={() => void handleSave()} />
        <PageTitle
          title={
            <div className="flex min-w-0 items-center gap-3">
              <AgentIconPicker
                value={draft.icon}
                onChange={(icon) => patch({ icon })}
                fallbackType="mcp_gateway"
                disabled={!editable || isBuiltIn}
                className="size-10 shrink-0 rounded-md"
              />
              <div className="min-w-0 flex-1">
                {editable && !isBuiltIn ? (
                  <TitleInput
                    ref={nameInput}
                    value={draft.name}
                    onChange={(name) => patch({ name })}
                    placeholder="Name"
                    invalid={tried && !!nameProblem}
                  />
                ) : (
                  <h1 className="truncate text-2xl leading-8 font-medium text-strong">
                    {gateway.name}
                  </h1>
                )}
              </div>
            </div>
          }
          error={tried ? nameProblem : null}
          chips={
            <>
              {isBuiltIn && <Chip>Built-in</Chip>}
              {isLegacyProfile && <Chip tone="warning">Profile</Chip>}
              {audience && (
                <AudienceChip
                  audience={audience}
                  owner={isBuiltIn ? null : gateway.createdBy}
                />
              )}
              {environmentName && <Chip>{environmentName}</Chip>}
            </>
          }
        />

        <div className="flex flex-col gap-4 pt-8 empty:hidden">
          {isGone && (
            <Notice tone="warning" title="This gateway was deleted">
              Someone deleted it while you had it open. What is shown here can
              no longer be saved.
            </Notice>
          )}
          {!isGone && !canEdit && !access.isPending && (
            <Notice tone="info" title="You can view this gateway">
              {refusal}.
            </Notice>
          )}
          {isLegacyProfile && (
            <Notice tone="warning" title="Legacy profile">
              This is a legacy entity that works both as MCP Gateway and LLM
              Proxy. It appears on both tables and shares Name, Team, and
              Labels.
            </Notice>
          )}
        </div>

        <div className="pt-12">
          <SectionStack>
            {isBuiltIn ? (
              gateway.description && (
                <Section title="About">
                  <Card>
                    <p className="text-sm text-pretty">
                      {gateway.description.replace(/\.?$/, ".")}{" "}
                      {builtInDocs && (
                        <ExternalDocsLink
                          href={builtInDocs}
                          className="text-primary underline-offset-4 hover:underline"
                          showIcon={false}
                        >
                          Learn more
                        </ExternalDocsLink>
                      )}
                    </p>
                  </Card>
                </Section>
              )
            ) : (
              <Section title="Description">
                <Card>
                  <Textarea
                    aria-label="Description"
                    value={draft.description}
                    onChange={(event) =>
                      patch({ description: event.target.value })
                    }
                    readOnly={!editable}
                    placeholder="What this gateway is for, so people pick the right one"
                    rows={2}
                  />
                </Card>
              </Section>
            )}

            {connect.visible && !isGone && (
              <div id="gateway-connect" className="scroll-mt-24">
                <Section title="Connect">
                  <RowCard>
                    <CardRow
                      label="Endpoint"
                      mono
                      value={endpoint}
                      actions={
                        <CopyButton read={endpoint} label="Copy endpoint" />
                      }
                    />
                    <Disclosure
                      title="How to connect"
                      open={guideOpen}
                      onOpenChange={setGuideOpen}
                    >
                      <McpGatewayConnectInstructions gateway={gateway} />
                    </Disclosure>
                  </RowCard>
                </Section>
              </div>
            )}

            {!isBuiltIn && !isGone && (
              <div id="gateway-permissions" className="scroll-mt-24">
                <ResourcePermissions
                  key={`access-${revision}`}
                  resource={permissionResource}
                  scope={gateway.id}
                  onDirtyChange={setPermissionsDirty}
                  registerSave={(save) => {
                    permissionsSave.current = save;
                  }}
                  lockedReason={
                    gateway.isPersonalGateway
                      ? "A personal MCP gateway is only for its owner."
                      : lockedReason && `${lockedReason}.`
                  }
                  variant="kit"
                />
              </div>
            )}

            <div id="gateway-settings" className="scroll-mt-24">
              <Section title="Settings">
                <Card>
                  <AgentForm
                    key={`form-${revision}`}
                    agent={gateway}
                    agentType={isLegacyProfile ? "profile" : "mcp_gateway"}
                    defaultIconType="mcp_gateway"
                    sections={["tools", "advanced"]}
                    readOnly={!editable}
                    openToolsCombobox={openToolsCombobox}
                    onSaved={() => {
                      const pending = pendingFormSave.current;
                      pendingFormSave.current = null;
                      pending?.resolve(true);
                    }}
                    footer={(state) => (
                      <FormStateBridge
                        state={state}
                        onChange={handleFormState}
                      />
                    )}
                  />
                </Card>
              </Section>
            </div>
          </SectionStack>
        </div>

        <SaveBar
          changes={isGone ? [] : changes}
          problem={tried ? problem : null}
          saving={saving}
          onDiscard={discard}
          onSave={() => void handleSave()}
        />
      </div>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete ${gateway.name}?`}
        description="It moves to Deleted, where it can be restored."
        confirmLabel="Delete gateway"
        isPending={deleteGateway.isPending}
        onConfirm={() =>
          deleteGateway.mutate(gateway.id, {
            onSuccess: (result) => {
              if (!result) return;
              toast.success("MCP Gateway deleted successfully");
              setConfirmDelete(false);
              onDeleted();
            },
          })
        }
      />
      <CloneAgentDialog
        agent={cloning ? gateway : null}
        onOpenChange={(open) => {
          if (!open) setCloning(false);
        }}
        onCloned={(cloned) =>
          router.push(`${GATEWAYS_HREF}/${encodeURIComponent(cloned.id)}`)
        }
      />
      <AgentVersionHistoryDialog
        agentId={historyOpen ? gateway.id : null}
        canModify={editable}
        onOpenChange={setHistoryOpen}
      />
    </>
  );
}

/**
 * Renders nothing; hands the form's save state to the page, whose one bar
 * saves the form along with the header and the access list.
 */
function FormStateBridge({
  state,
  onChange,
}: {
  state: AgentFormFooterState;
  onChange: (state: FormState) => void;
}) {
  const { formId, isSaving, isDirty, canSubmit } = state;
  const latest = useRef(onChange);
  latest.current = onChange;
  useEffect(() => {
    latest.current({ formId, isSaving, isDirty, canSubmit });
  }, [formId, isSaving, isDirty, canSubmit]);
  return null;
}

function identityOf(gateway: {
  name: string;
  icon?: string | null;
  description?: string | null;
}): GatewayIdentity {
  return {
    name: gateway.name,
    icon: gateway.icon ?? null,
    description: gateway.description ?? "",
  };
}

/** The empty state's icon, for the page wrapper. */
export const GATEWAY_ICON = Waypoints;
