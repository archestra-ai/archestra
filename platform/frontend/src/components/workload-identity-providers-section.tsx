// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
"use client";

import { DocsPage } from "@archestra/shared";
import type { ColumnDef } from "@tanstack/react-table";
import { Bot, CircleAlert, Loader2, Pencil, Trash2, Users } from "lucide-react";
import { useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { ExternalDocsLink } from "@/components/external-docs-link";
import { FormDialog } from "@/components/form-dialog";
import { QueryLoadError } from "@/components/query-load-error";
import { TableRowActions } from "@/components/table-row-actions";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import {
  DialogBody,
  DialogForm,
  DialogStickyFooter,
} from "@/components/ui/dialog";
import { FieldDescription } from "@/components/ui/field-description";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import {
  useDeleteWorkloadAgent,
  useDeleteWorkloadIdentityProvider,
  useSaveWorkloadIdentityProvider,
  useWorkloadAgents,
  useWorkloadIdentityProviders,
  type WorkloadAgent,
  type WorkloadIdentityProvider,
  type WorkloadIdentityProviderBody,
} from "@/lib/workload-identity-provider.query";

type SectionProps = {
  oauthClientId: string;
  canUpdate: boolean;
  /** The add dialog, opened from the page header's Add provider button. */
  createOpen: boolean;
  onCreateOpenChange: (open: boolean) => void;
};

/**
 * The agent platforms trusted to sign agents in as an OAuth client. An agent
 * presents a Workload Authorization Grant its platform signed and gets a
 * short-lived MCP gateway token, with no client secret and no user.
 */
function WorkloadIdentityProvidersSection({
  oauthClientId,
  canUpdate,
  createOpen,
  onCreateOpenChange,
}: SectionProps) {
  const { data, isPending, isLoadingError, refetch } =
    useWorkloadIdentityProviders(oauthClientId);
  const providers = useMemo(() => data ?? [], [data]);
  const deleteMutation = useDeleteWorkloadIdentityProvider(oauthClientId);
  const [editing, setEditing] = useState<WorkloadIdentityProvider | null>(null);
  const [toDelete, setToDelete] = useState<WorkloadIdentityProvider | null>(
    null,
  );
  const [agentsOf, setAgentsOf] = useState<WorkloadIdentityProvider | null>(
    null,
  );

  const columns: ColumnDef<WorkloadIdentityProvider>[] = useMemo(
    () => [
      {
        id: "name",
        accessorKey: "name",
        header: "Name",
        size: 320,
        cell: ({ row }) => (
          <div className="min-w-0">
            <div className="truncate font-medium">{row.original.name}</div>
            <code className="block truncate font-mono text-xs text-muted-foreground">
              {row.original.issuer}
            </code>
          </div>
        ),
      },
      {
        id: "claim",
        header: "Claim",
        size: 160,
        cell: ({ row }) =>
          row.original.claimName ? (
            <code className="font-mono text-xs">
              {row.original.claimName}={row.original.claimValue}
            </code>
          ) : (
            <span className="text-muted-foreground">Any</span>
          ),
      },
      {
        id: "agents",
        header: "Agents",
        size: 110,
        cell: ({ row }) => (
          <Button
            variant="link"
            size="xs"
            className="h-auto px-0"
            onClick={() => setAgentsOf(row.original)}
          >
            {row.original.agentCount} of {row.original.maxAgents}
          </Button>
        ),
      },
      {
        accessorKey: "lastUsedAt",
        header: "Last used",
        size: 130,
        cell: ({ row }) =>
          row.original.lastUsedAt ? (
            formatRelativeTimeFromNow(row.original.lastUsedAt, { strict: true })
          ) : (
            <span className="text-muted-foreground">Never</span>
          ),
      },
      ...(canUpdate
        ? [
            {
              id: "actions",
              header: "Actions",
              size: 100,
              cell: ({ row }) => (
                <TableRowActions
                  itemName={row.original.name}
                  actions={[
                    {
                      icon: <Pencil className="h-4 w-4" />,
                      label: "Edit workload identity provider",
                      onClick: () => setEditing(row.original),
                    },
                    {
                      icon: <Trash2 className="h-4 w-4" />,
                      label: "Delete workload identity provider",
                      onClick: () => setToDelete(row.original),
                      variant: "destructive" as const,
                    },
                  ]}
                />
              ),
            } satisfies ColumnDef<WorkloadIdentityProvider>,
          ]
        : []),
    ],
    [canUpdate],
  );

  if (isLoadingError) {
    return (
      <QueryLoadError
        title="Couldn't load workload identity providers"
        onRetry={() => refetch()}
      />
    );
  }

  return (
    <section className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Let agents on a platform you trust sign in to this client&apos;s MCP
        gateways with a grant their platform signs, with no secret to hand out.{" "}
        <ExternalDocsLink
          href={getFrontendDocsUrl(
            DocsPage.PlatformWorkloadIdentity,
            "workload-authorization-grants",
          )}
        >
          Learn more
        </ExternalDocsLink>
      </p>
      <DataTable
        resetPageKey={oauthClientId}
        columns={columns}
        data={providers}
        getRowId={(row) => row.id}
        isLoading={isPending}
        emptyIcon={Bot}
        emptyMessage="No workload identity providers"
        emptyDescription="Add an agent platform to let its agents sign in as this client."
        hidePaginationWhenSinglePage
        fixedWidthColumnIds={["claim", "agents", "lastUsedAt", "actions"]}
        flexibleColumnIds={["name"]}
      />

      <ProviderDialog
        key={editing?.id ?? "new"}
        oauthClientId={oauthClientId}
        provider={editing}
        open={createOpen || !!editing}
        onOpenChange={(open) => {
          if (open) return;
          setEditing(null);
          onCreateOpenChange(false);
        }}
      />
      <AgentsDialog
        oauthClientId={oauthClientId}
        provider={agentsOf}
        canUpdate={canUpdate}
        onClose={() => setAgentsOf(null)}
      />
      <DeleteConfirmDialog
        open={!!toDelete}
        onOpenChange={(open) => !open && setToDelete(null)}
        title="Delete workload identity provider"
        description="Its agents can no longer sign in, and the tokens they hold stop working at once."
        isPending={deleteMutation.isPending}
        onConfirm={async () => {
          if (!toDelete) return;
          await deleteMutation.mutateAsync(toDelete.id);
          setToDelete(null);
        }}
        confirmLabel="Delete"
        pendingLabel="Deleting..."
      />
    </section>
  );
}

/**
 * The section as a detail page's tab: it needs an enterprise license, and
 * without one the tab says so instead.
 */
export function WorkloadIdentityProvidersTab(props: SectionProps) {
  const federationAvailable = useEnterpriseFeature("core");
  if (!federationAvailable) {
    return (
      <InlineNotice variant="info">
        <CircleAlert />
        <InlineNoticeText>
          Workload identity providers need an enterprise license. They let
          agents on another platform sign in with a grant that platform signs
          instead of the client secret.
        </InlineNoticeText>
      </InlineNotice>
    );
  }
  return <WorkloadIdentityProvidersSection {...props} />;
}

// === Internal helpers

type KeySource = WorkloadIdentityProvider["keySource"];

const KEY_SOURCES: { value: KeySource; label: string }[] = [
  { value: "issuer_metadata", label: "Issuer metadata" },
  { value: "jwks_url", label: "JWK Set URL" },
  { value: "inline_jwks", label: "Pasted JWK Set" },
];

type FormValues = {
  name: string;
  issuer: string;
  keySource: KeySource;
  jwksUrl: string;
  jwks: string;
  claimName: string;
  claimValue: string;
  maxAgents: string;
};

function ProviderDialog({
  oauthClientId,
  provider,
  open,
  onOpenChange,
}: {
  oauthClientId: string;
  provider: WorkloadIdentityProvider | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const save = useSaveWorkloadIdentityProvider(oauthClientId);
  const form = useForm<FormValues>({
    defaultValues: {
      name: provider?.name ?? "",
      issuer: provider?.issuer ?? "",
      keySource: provider?.keySource ?? "issuer_metadata",
      jwksUrl: provider?.jwksUrl ?? "",
      jwks: provider?.jwks ? JSON.stringify(provider.jwks, null, 2) : "",
      claimName: provider?.claimName ?? "",
      claimValue: provider?.claimValue ?? "",
      maxAgents: String(provider?.maxAgents ?? 1000),
    },
  });
  const keySource = form.watch("keySource");

  const handleSubmit = form.handleSubmit(async (values) => {
    let jwks: WorkloadIdentityProviderBody["jwks"] = null;
    if (values.keySource === "inline_jwks") {
      const parsed = parseJwks(values.jwks);
      if (!parsed) {
        form.setError("jwks", {
          message: 'Paste a JWK Set: a JSON object with a "keys" list.',
        });
        return;
      }
      jwks = parsed;
    }
    const claimName = values.claimName.trim();
    const body: WorkloadIdentityProviderBody = {
      name: values.name.trim(),
      issuer: values.issuer.trim(),
      keySource: values.keySource,
      jwksUrl: values.keySource === "jwks_url" ? values.jwksUrl.trim() : null,
      jwks,
      claimName: claimName || null,
      claimValue: claimName ? values.claimValue.trim() : null,
      maxAgents: Number(values.maxAgents),
    };
    const saved = await save
      .mutateAsync({ providerId: provider?.id, body })
      // Errors were toasted; keep the dialog open to fix them.
      .catch(() => null);
    if (saved) onOpenChange(false);
  });

  const isComplete =
    form.watch("name").trim() &&
    form.watch("issuer").trim() &&
    (keySource !== "jwks_url" || form.watch("jwksUrl").trim()) &&
    (keySource !== "inline_jwks" || form.watch("jwks").trim()) &&
    (!form.watch("claimName").trim() || form.watch("claimValue").trim()) &&
    Number(form.watch("maxAgents")) >= 1;
  const jwksError = form.formState.errors.jwks?.message;

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title={
        provider
          ? "Edit workload identity provider"
          : "Add workload identity provider"
      }
      description={
        provider
          ? "Changing the issuer, keys, or claim revokes the tokens its agents hold."
          : "Agents whose grants this issuer signed are trusted to sign in as this client."
      }
      size="medium"
      isDirty={form.formState.isDirty}
    >
      <DialogForm
        className="flex min-h-0 flex-1 flex-col"
        onSubmit={handleSubmit}
      >
        <DialogBody className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="workload-provider-name">Name</Label>
            <Input
              id="workload-provider-name"
              placeholder="Acme agent platform"
              {...form.register("name", { required: true })}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="workload-provider-issuer">Issuer URL</Label>
            <Input
              id="workload-provider-issuer"
              placeholder="https://acme.agents.example.com"
              className="font-mono text-sm"
              {...form.register("issuer", { required: true })}
            />
            <FieldDescription>
              The grant&apos;s <code>iss</code> claim, exactly.
            </FieldDescription>
          </div>
          <div className="space-y-2">
            <Label htmlFor="workload-provider-key-source">Signing keys</Label>
            <Select
              value={keySource}
              onValueChange={(value) =>
                form.setValue("keySource", value as KeySource, {
                  shouldDirty: true,
                })
              }
            >
              <SelectTrigger
                id="workload-provider-key-source"
                className="w-full"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {KEY_SOURCES.map((source) => (
                  <SelectItem key={source.value} value={source.value}>
                    {source.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {keySource === "issuer_metadata" && (
              <FieldDescription>
                Read from the issuer&apos;s OpenID Connect or OAuth metadata.
              </FieldDescription>
            )}
          </div>
          {keySource === "jwks_url" && (
            <div className="space-y-2">
              <Label htmlFor="workload-provider-jwks-url">JWK Set URL</Label>
              <Input
                id="workload-provider-jwks-url"
                placeholder="https://acme.agents.example.com/keys.json"
                className="font-mono text-sm"
                {...form.register("jwksUrl")}
              />
            </div>
          )}
          {keySource === "inline_jwks" && (
            <div className="space-y-2">
              <Label htmlFor="workload-provider-jwks">JWK Set</Label>
              <Textarea
                id="workload-provider-jwks"
                rows={6}
                placeholder='{"keys": [...]}'
                className="font-mono text-xs"
                {...form.register("jwks")}
              />
              {jwksError ? (
                <p className="text-sm text-destructive">{jwksError}</p>
              ) : (
                <FieldDescription>
                  Public keys only. Update them here when the platform rotates
                  its keys.
                </FieldDescription>
              )}
            </div>
          )}
          <div className="space-y-2">
            <Label htmlFor="workload-provider-claim-name">
              Required claim (Optional)
            </Label>
            <div className="grid grid-cols-2 gap-2">
              <Input
                id="workload-provider-claim-name"
                placeholder="tenant"
                aria-label="Claim name"
                className="font-mono text-sm"
                {...form.register("claimName")}
              />
              <Input
                placeholder="acme"
                aria-label="Claim value"
                className="font-mono text-sm"
                {...form.register("claimValue")}
              />
            </div>
            <FieldDescription>
              For an issuer shared by several tenants: only grants with this
              claim are trusted.
            </FieldDescription>
          </div>
          <div className="space-y-2">
            <Label htmlFor="workload-provider-max-agents">Agent limit</Label>
            <Input
              id="workload-provider-max-agents"
              type="number"
              min={1}
              className="w-32"
              {...form.register("maxAgents", { required: true })}
            />
            <FieldDescription>
              How many different agents this provider may sign in.
            </FieldDescription>
          </div>
        </DialogBody>
        <DialogStickyFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={save.isPending}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={save.isPending || !isComplete}>
            {save.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
            <span>{provider ? "Save" : "Add"}</span>
          </Button>
        </DialogStickyFooter>
      </DialogForm>
    </FormDialog>
  );
}

/** The agents a provider has signed in, each removable to cut it off. */
function AgentsDialog({
  oauthClientId,
  provider,
  canUpdate,
  onClose,
}: {
  oauthClientId: string;
  provider: WorkloadIdentityProvider | null;
  canUpdate: boolean;
  onClose: () => void;
}) {
  const scope = { oauthClientId, providerId: provider?.id };
  const { data, isPending, isLoadingError, refetch } = useWorkloadAgents(scope);
  const remove = useDeleteWorkloadAgent(scope);
  const [toRemove, setToRemove] = useState<WorkloadAgent | null>(null);
  const columns: ColumnDef<WorkloadAgent>[] = useMemo(
    () => [
      {
        id: "agent",
        header: "Agent",
        size: 300,
        cell: ({ row }) => (
          <div className="min-w-0">
            <div className="truncate font-medium">
              {row.original.nickname ?? (
                <span className="text-muted-foreground">No nickname</span>
              )}
            </div>
            <code className="block truncate font-mono text-xs text-muted-foreground">
              {row.original.subject}
            </code>
          </div>
        ),
      },
      {
        accessorKey: "lastSeenAt",
        header: "Last seen",
        size: 130,
        cell: ({ row }) =>
          formatRelativeTimeFromNow(row.original.lastSeenAt, { strict: true }),
      },
      ...(canUpdate
        ? [
            {
              id: "actions",
              header: "Actions",
              size: 80,
              cell: ({ row }) => (
                <TableRowActions
                  itemName={row.original.nickname ?? row.original.subject}
                  actions={[
                    {
                      icon: <Trash2 className="h-4 w-4" />,
                      label: "Remove agent",
                      onClick: () => setToRemove(row.original),
                      variant: "destructive" as const,
                    },
                  ]}
                />
              ),
            } satisfies ColumnDef<WorkloadAgent>,
          ]
        : []),
    ],
    [canUpdate],
  );

  return (
    <FormDialog
      open={!!provider}
      onOpenChange={(open) => !open && onClose()}
      title={provider ? `Agents of ${provider.name}` : "Agents"}
      description="Removing an agent revokes its tokens. It is added again the next time it signs in."
      size="medium"
    >
      <DialogBody>
        {isLoadingError ? (
          <QueryLoadError
            title="Couldn't load agents"
            onRetry={() => refetch()}
          />
        ) : (
          <DataTable
            resetPageKey={provider?.id ?? ""}
            columns={columns}
            data={data ?? []}
            getRowId={(row) => row.id}
            isLoading={isPending && !!provider}
            emptyIcon={Users}
            emptyMessage="No agents yet"
            emptyDescription="Agents appear here the first time they sign in."
            hidePaginationWhenSinglePage
            fixedWidthColumnIds={["lastSeenAt", "actions"]}
            flexibleColumnIds={["agent"]}
          />
        )}
      </DialogBody>
      <DeleteConfirmDialog
        open={!!toRemove}
        onOpenChange={(open) => !open && setToRemove(null)}
        title="Remove agent"
        description="The tokens it holds stop working at once."
        isPending={remove.isPending}
        onConfirm={async () => {
          if (!toRemove) return;
          await remove.mutateAsync(toRemove.id);
          setToRemove(null);
        }}
        confirmLabel="Remove"
        pendingLabel="Removing..."
      />
    </FormDialog>
  );
}

function parseJwks(text: string): WorkloadIdentityProviderBody["jwks"] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Array.isArray((parsed as { keys?: unknown }).keys)
  )
    return null;
  return parsed as WorkloadIdentityProviderBody["jwks"];
}
