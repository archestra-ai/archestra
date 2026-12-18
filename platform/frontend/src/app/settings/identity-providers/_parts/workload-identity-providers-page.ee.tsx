// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
"use client";

import { DocsPage } from "@archestra/shared";
import type { ColumnDef } from "@tanstack/react-table";
import { Bot, Loader2, Pencil, Plus, ShieldUser, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { useSetSettingsAction } from "@/app/settings/layout";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { ExternalDocsLink } from "@/components/external-docs-link";
import { FormDialog } from "@/components/form-dialog";
import Link from "@/components/link";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PermissionButton } from "@/components/ui/permission-button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import {
  useDeleteWorkloadIdentityProvider,
  useSaveWorkloadIdentityProvider,
  useWorkloadIdentityProviders,
  type WorkloadIdentityProvider,
  type WorkloadIdentityProviderBody,
} from "@/lib/workload-identity-provider.query";

/**
 * The token issuers the organization trusts: CI systems, clusters, and agent
 * platforms. A service account's or OAuth client's federated credential names
 * one and says which of its workloads or agents may sign in.
 */
export function WorkloadIdentityProvidersContent() {
  const { data, isPending, isLoadingError, refetch } =
    useWorkloadIdentityProviders();
  const providers = useMemo(() => data ?? [], [data]);
  const { data: canUpdate } = useHasPermissions({
    identityProvider: ["update"],
  });
  const { data: canDelete } = useHasPermissions({
    identityProvider: ["delete"],
  });
  const deleteMutation = useDeleteWorkloadIdentityProvider();
  const setActionButton = useSetSettingsAction();
  const [createOpen, setCreateOpen] = useState(false);
  const [editing, setEditing] = useState<WorkloadIdentityProvider | null>(null);
  const [toDelete, setToDelete] = useState<WorkloadIdentityProvider | null>(
    null,
  );

  useEffect(() => {
    setActionButton(
      <PermissionButton
        permissions={{ identityProvider: ["create"] }}
        size="sm"
        onClick={() => setCreateOpen(true)}
      >
        <Plus className="size-4" />
        <span>Add provider</span>
      </PermissionButton>,
    );
    return () => setActionButton(null);
  }, [setActionButton]);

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
        id: "keys",
        header: "Signing keys",
        size: 150,
        cell: ({ row }) => keySourceSummary(row.original),
      },
      {
        id: "trustedBy",
        header: "Trusted by",
        size: 260,
        cell: ({ row }) => <TrustedByCell provider={row.original} />,
      },
      ...(canUpdate || canDelete
        ? [
            {
              id: "actions",
              header: "Actions",
              size: 100,
              cell: ({ row }) => (
                <TableRowActions
                  itemName={row.original.name}
                  actions={[
                    ...(canUpdate
                      ? [
                          {
                            icon: <Pencil className="h-4 w-4" />,
                            label: "Edit workload identity provider",
                            onClick: () => setEditing(row.original),
                          },
                        ]
                      : []),
                    ...(canDelete
                      ? [
                          {
                            icon: <Trash2 className="h-4 w-4" />,
                            label: "Delete workload identity provider",
                            onClick: () => setToDelete(row.original),
                            variant: "destructive" as const,
                            disabled: row.original.trustedBy.length > 0,
                            disabledTooltip:
                              "Delete the federated credentials that trust it first.",
                          },
                        ]
                      : []),
                  ]}
                />
              ),
            } satisfies ColumnDef<WorkloadIdentityProvider>,
          ]
        : []),
    ],
    [canUpdate, canDelete],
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
        A federated credential on a service account or OAuth client names a
        provider and says which of its workloads or agents it admits.{" "}
        <ExternalDocsLink
          href={getFrontendDocsUrl(DocsPage.PlatformWorkloadIdentity)}
        >
          Learn more
        </ExternalDocsLink>
      </p>
      <DataTable
        columns={columns}
        data={providers}
        getRowId={(row) => row.id}
        isLoading={isPending}
        emptyIcon={Bot}
        emptyMessage="No workload identity providers"
        emptyDescription="Add a CI system, cluster, or agent platform, or add a federated credential by issuer and it is added here."
        hidePaginationWhenSinglePage
        fixedWidthColumnIds={["keys", "actions"]}
        flexibleColumnIds={["name", "trustedBy"]}
      />

      <ProviderDialog
        key={editing?.id ?? "new"}
        provider={editing}
        open={createOpen || !!editing}
        onOpenChange={(open) => {
          if (open) return;
          setEditing(null);
          setCreateOpen(false);
        }}
      />
      <DeleteConfirmDialog
        open={!!toDelete}
        onOpenChange={(open) => !open && setToDelete(null)}
        title="Delete workload identity provider"
        description={`Delete "${toDelete?.name ?? ""}"? No credential trusts it, so nothing stops working.`}
        isPending={deleteMutation.isPending}
        onConfirm={async () => {
          if (!toDelete) return;
          await deleteMutation.mutateAsync(toDelete.id).catch(() => null);
          setToDelete(null);
        }}
        confirmLabel="Delete"
        pendingLabel="Deleting..."
      />
    </section>
  );
}

// === Internal helpers

type KeySource = WorkloadIdentityProvider["keySource"];

const KEY_SOURCES: { value: KeySource; label: string }[] = [
  { value: "issuer_metadata", label: "Issuer metadata" },
  { value: "jwks_url", label: "JWK Set URL" },
  { value: "inline_jwks", label: "Pasted JWK Set" },
];

function keySourceSummary(provider: WorkloadIdentityProvider): string {
  if (provider.keySource === "inline_jwks") {
    const count = provider.jwks?.keys.length ?? 0;
    return `Pasted, ${count} ${count === 1 ? "key" : "keys"}`;
  }
  return provider.keySource === "jwks_url" ? "JWK Set URL" : "Issuer metadata";
}

/** The service accounts and OAuth clients whose credentials name it. */
function TrustedByCell({ provider }: { provider: WorkloadIdentityProvider }) {
  if (provider.trustedBy.length === 0) {
    return <span className="text-muted-foreground">Nothing yet</span>;
  }
  return (
    <div className="flex min-w-0 flex-wrap gap-x-3 gap-y-1">
      {provider.trustedBy.map((owner) => {
        const Icon = owner.kind === "serviceAccount" ? Bot : ShieldUser;
        const base =
          owner.kind === "serviceAccount"
            ? "/settings/service-accounts"
            : "/settings/oauth-clients";
        return (
          <Link
            key={`${owner.kind}:${owner.id}`}
            href={`${base}/${owner.id}?tab=federated-credentials`}
            className="inline-flex min-w-0 items-center gap-1 text-sm hover:underline"
          >
            <Icon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{owner.name}</span>
          </Link>
        );
      })}
    </div>
  );
}

type FormValues = {
  name: string;
  issuer: string;
  keySource: KeySource;
  jwksUrl: string;
  jwks: string;
};

function ProviderDialog({
  provider,
  open,
  onOpenChange,
}: {
  provider: WorkloadIdentityProvider | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const save = useSaveWorkloadIdentityProvider();
  const form = useForm<FormValues>({
    defaultValues: {
      name: provider?.name ?? "",
      issuer: provider?.issuer ?? "",
      keySource: provider?.keySource ?? "issuer_metadata",
      jwksUrl: provider?.jwksUrl ?? "",
      jwks: provider?.jwks ? JSON.stringify(provider.jwks, null, 2) : "",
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
    const body: WorkloadIdentityProviderBody = {
      name: values.name.trim(),
      issuer: values.issuer.trim(),
      keySource: values.keySource,
      jwksUrl: values.keySource === "jwks_url" ? values.jwksUrl.trim() : null,
      jwks,
    };
    const saved = await save
      .mutateAsync({ id: provider?.id, body })
      // Errors were toasted; keep the dialog open to fix them.
      .catch(() => null);
    if (saved) onOpenChange(false);
  });

  const isComplete =
    form.watch("name").trim() &&
    form.watch("issuer").trim() &&
    (keySource !== "jwks_url" || form.watch("jwksUrl").trim()) &&
    (keySource !== "inline_jwks" || form.watch("jwks").trim());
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
          ? "Changing the issuer or keys revokes the tokens of every credential that trusts it, and forgets the agents they admitted."
          : "Tokens this issuer signs are checked against its keys. A federated credential then says which of its workloads or agents may sign in."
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
              The tokens&apos; <code>iss</code> claim, exactly.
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
                Read from the issuer&apos;s OpenID Connect or OAuth metadata. It
                must be a public https URL.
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
                  Public keys only, for an issuer this deployment cannot reach.
                  Update them here when the issuer rotates its keys.
                </FieldDescription>
              )}
            </div>
          )}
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
