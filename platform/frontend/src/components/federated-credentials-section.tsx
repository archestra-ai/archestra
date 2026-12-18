// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
"use client";

import { DocsPage } from "@archestra/shared";
import type { ColumnDef } from "@tanstack/react-table";
import {
  CircleAlert,
  Fingerprint,
  KeyRound,
  ListFilter,
  Loader2,
  Pencil,
  Plus,
  Trash2,
  Users,
} from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { type UseFormReturn, useFieldArray, useForm } from "react-hook-form";
import {
  type SimpleIcon,
  siGithubactions,
  siGitlab,
  siGooglecloud,
  siKubernetes,
} from "simple-icons";
import { CopyableCode } from "@/components/copyable-code";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { ExternalDocsLink } from "@/components/external-docs-link";
import {
  CollectionFilters,
  FilterBar,
  FilterSelect,
  filterSearchClass,
} from "@/components/filter-bar";
import { FormDialog } from "@/components/form-dialog";
import { QueryLoadError } from "@/components/query-load-error";
import { SearchInput } from "@/components/search-input";
import { TableRowActions } from "@/components/table-row-actions";
import { BulkActions } from "@/components/ui/bulk-actions-bar";
import { BulkActionsScope } from "@/components/ui/bulk-actions-context";
import { createSelectColumn } from "@/components/ui/bulk-select-column";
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
  RadioGroup,
  RadioGroupItem,
  radioCardClass,
} from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { reportBulkOutcome } from "@/lib/bulk-action";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import {
  type FederatedCredential,
  type FederatedCredentialBody,
  type FederatedCredentialOwner,
  useBulkDeleteFederatedCredentials,
  useDeleteFederatedCredential,
  useDeleteWorkloadAgent,
  useFederatedCredentials,
  useSaveFederatedCredential,
  useWorkloadAgents,
  type WorkloadAgent,
} from "@/lib/federated-credential.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useBulkSelection } from "@/lib/hooks/use-bulk-selection";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import {
  useWorkloadIdentityProviders,
  type WorkloadIdentityProvider,
} from "@/lib/workload-identity-provider.query";

/**
 * Federated credentials of a service account or an OAuth client: trust
 * policies that let a CI job or other workload sign in as it with its own
 * OIDC token, so no API key or client secret has to be stored with it. Laid
 * out like a service account's API keys tab: filters and the Add button on
 * one row, then the table.
 */
export function FederatedCredentialsSection({
  owner,
  canUpdate,
  createOpen,
  onCreateOpenChange,
}: {
  owner: FederatedCredentialOwner;
  canUpdate: boolean;
  /** The add dialog, opened from the page header's Add credential button. */
  createOpen: boolean;
  onCreateOpenChange: (open: boolean) => void;
}) {
  const { data, isPending, isLoadingError, refetch } =
    useFederatedCredentials(owner);
  const credentials = useMemo(() => data ?? [], [data]);
  const deleteMutation = useDeleteFederatedCredential(owner);
  const bulkDelete = useBulkDeleteFederatedCredentials(owner);
  const [editing, setEditing] = useState<FederatedCredential | null>(null);
  const [toDelete, setToDelete] = useState<FederatedCredential | null>(null);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [added, setAdded] = useState<FederatedCredential | null>(null);
  const [agentsOf, setAgentsOf] = useState<FederatedCredential | null>(null);
  const [search, setSearch] = useState("");
  const [providerFilter, setProviderFilter] = useState(ALL);

  const hasActiveFilters = search.trim().length > 0 || providerFilter !== ALL;
  const clearFilters = useCallback(() => {
    setSearch("");
    setProviderFilter(ALL);
  }, []);

  // Only the providers the account actually trusts are worth filtering by.
  // Each label keeps one of its issuers, so its option can show the logo.
  const providers = useMemo(() => {
    const issuerByLabel = new Map<string, string>();
    for (const c of credentials) {
      issuerByLabel.set(providerLabel(c.issuer), c.issuer);
    }
    return [...issuerByLabel.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [credentials]);

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    return credentials.filter((credential) => {
      if (
        query &&
        !credential.name.toLowerCase().includes(query) &&
        !(credential.subject ?? "").toLowerCase().includes(query)
      ) {
        return false;
      }
      if (
        providerFilter !== ALL &&
        providerLabel(credential.issuer) !== providerFilter
      ) {
        return false;
      }
      return true;
    });
  }, [credentials, search, providerFilter]);

  const {
    rowSelection,
    setRowSelection,
    onPageRowIdsChange,
    clearSelection,
    selected,
  } = useBulkSelection({
    rows: filtered,
    getId: (credential) => credential.id,
    filterSignature: `${owner.id}|${search}|${providerFilter}`,
  });

  const columns: ColumnDef<FederatedCredential>[] = useMemo(
    () => [
      ...(canUpdate
        ? [
            createSelectColumn<FederatedCredential>({
              rowLabel: (credential) => `Select ${credential.name}`,
              allLabel: "Select all federated credentials on this page",
            }),
          ]
        : []),
      {
        id: "name",
        accessorKey: "name",
        header: "Name",
        size: 320,
        cell: ({ row }) => {
          const label = providerLabel(row.original.issuer);
          return (
            // The subject sits under the name, as a virtual key's prefix does:
            // together they say which workload this trusts.
            <div className="flex min-w-0 items-center gap-2.5">
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex shrink-0">
                    <ProviderLogo
                      preset={presetForIssuer(row.original.issuer)}
                      className="size-5"
                    />
                    <span className="sr-only">{label}</span>
                  </span>
                </TooltipTrigger>
                <TooltipContent>{label}</TooltipContent>
              </Tooltip>
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium" title={row.original.name}>
                  {row.original.name}
                </div>
                {row.original.subject ? (
                  <code
                    className="block truncate font-mono text-xs text-muted-foreground"
                    title={row.original.subject}
                  >
                    {row.original.subject}
                  </code>
                ) : (
                  <span className="block truncate text-xs text-muted-foreground">
                    Any agent it vouches for
                  </span>
                )}
              </div>
            </div>
          );
        },
      },
      {
        id: "conditions",
        header: "Conditions",
        size: 120,
        cell: ({ row }) => (
          <ClaimConditionsCell conditions={row.original.claimConditions} />
        ),
      },
      ...(owner.kind === "oauthClient"
        ? [
            {
              id: "agents",
              header: "Agents",
              size: 140,
              cell: ({ row }) =>
                row.original.admits === "any_agent" ? (
                  <Button
                    variant="link"
                    size="xs"
                    className="h-auto px-0"
                    onClick={() => setAgentsOf(row.original)}
                  >
                    {row.original.agentCount} of {row.original.maxAgents}
                  </Button>
                ) : (
                  <span className="whitespace-nowrap text-muted-foreground">
                    One workload
                  </span>
                ),
            } satisfies ColumnDef<FederatedCredential>,
          ]
        : []),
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
              // Two icon buttons plus the cell's padding; any narrower and
              // they press against the table's right edge.
              size: 100,
              cell: ({ row }) => (
                <TableRowActions
                  itemName={row.original.name}
                  actions={[
                    {
                      icon: <Pencil className="h-4 w-4" />,
                      label: "Edit federated credential",
                      onClick: () => setEditing(row.original),
                    },
                    {
                      icon: <Trash2 className="h-4 w-4" />,
                      label: "Delete federated credential",
                      onClick: () => setToDelete(row.original),
                      variant: "destructive" as const,
                    },
                  ]}
                />
              ),
            } satisfies ColumnDef<FederatedCredential>,
          ]
        : []),
    ],
    [canUpdate, owner.kind],
  );

  if (isLoadingError) {
    return (
      <QueryLoadError
        title="Couldn't load federated credentials"
        onRetry={() => refetch()}
      />
    );
  }

  return (
    <BulkActionsScope>
      <section className="space-y-4">
        <p className="text-sm text-muted-foreground">
          {owner.kind === "oauthClient"
            ? "Let CI jobs and other workloads sign in with their own OIDC token, and agents with a grant their platform signs, with no secret to store or rotate."
            : "Let CI jobs and other workloads sign in with their own OIDC token, with no secret to store or rotate."}{" "}
          <ExternalDocsLink
            href={getFrontendDocsUrl(DocsPage.PlatformWorkloadIdentity)}
          >
            Learn more
          </ExternalDocsLink>
        </p>
        {credentials.length > 0 && (
          <CollectionFilters>
            <FilterBar
              onClearFilters={hasActiveFilters ? clearFilters : undefined}
              search={
                <SearchInput
                  objectNamePlural="credentials"
                  searchFields={["name", "subject"]}
                  className={filterSearchClass}
                  syncQueryParams={false}
                  value={search}
                  onSearchChange={setSearch}
                />
              }
            >
              {providers.length > 1 && (
                <FilterSelect
                  value={providerFilter}
                  onValueChange={setProviderFilter}
                  placeholder="Filter by provider"
                  items={[
                    {
                      value: ALL,
                      label: "All providers",
                      content: (
                        <span className="inline-flex items-center gap-1.5 text-sm">
                          <ListFilter
                            aria-hidden
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                          All providers
                        </span>
                      ),
                    },
                    ...providers.map(([label, issuer]) => ({
                      value: label,
                      label,
                      content: (
                        <span className="inline-flex items-center gap-1.5 text-sm">
                          <ProviderLogo
                            preset={presetForIssuer(issuer)}
                            className="size-3.5"
                          />
                          {label}
                        </span>
                      ),
                    })),
                  ]}
                />
              )}
            </FilterBar>
          </CollectionFilters>
        )}

        {canUpdate && (
          <BulkActions
            count={selected.length}
            noun="federated credential"
            onClear={clearSelection}
            busy={bulkDelete.isPending}
          >
            <Button
              variant="destructive"
              size="sm"
              onClick={() => setBulkDeleteOpen(true)}
            >
              <Trash2 className="h-4 w-4" />
              <span>Delete</span>
            </Button>
          </BulkActions>
        )}

        <DataTable
          // The search and filters live in this component, not in the URL.

          resetPageKey={`${search}|${providerFilter}`}
          columns={columns}
          data={filtered}
          getRowId={(row) => row.id}
          isLoading={isPending}
          rowSelection={rowSelection}
          onRowSelectionChange={setRowSelection}
          onPageRowIdsChange={onPageRowIdsChange}
          hideSelectedCount
          emptyIcon={Fingerprint}
          emptyMessage="No federated credentials"
          emptyDescription={
            owner.kind === "serviceAccount"
              ? "Add one to let a CI job sign in as this account without an API key."
              : "Add one to let a CI job sign in as this client without its secret."
          }
          hasActiveFilters={hasActiveFilters}
          filteredEmptyMessage="No federated credentials match your filters"
          onClearFilters={clearFilters}
          hidePaginationWhenSinglePage
          fixedWidthColumnIds={[
            "conditions",
            "agents",
            "lastUsedAt",
            "actions",
          ]}
          flexibleColumnIds={["name"]}
        />

        <FederatedCredentialDialog
          key={editing?.id ?? "new"}
          owner={owner}
          credential={editing}
          open={createOpen || !!editing}
          onOpenChange={(open) => {
            if (open) return;
            setEditing(null);
            onCreateOpenChange(false);
          }}
          onAdded={setAdded}
        />
        <CredentialAddedDialog
          credential={added}
          owner={owner}
          onClose={() => setAdded(null)}
        />
        {owner.kind === "oauthClient" && (
          <AgentsDialog
            oauthClientId={owner.id}
            credential={agentsOf}
            canUpdate={canUpdate}
            onClose={() => setAgentsOf(null)}
          />
        )}
        <DeleteConfirmDialog
          open={!!toDelete}
          onOpenChange={(open) => !open && setToDelete(null)}
          title="Delete federated credential"
          description="Workloads and agents that use it can no longer sign in, and the tokens it issued stop working at once."
          isPending={deleteMutation.isPending}
          onConfirm={async () => {
            if (!toDelete) return;
            await deleteMutation.mutateAsync(toDelete.id);
            setToDelete(null);
          }}
          confirmLabel="Delete"
          pendingLabel="Deleting..."
        />
        <DeleteConfirmDialog
          open={bulkDeleteOpen}
          onOpenChange={setBulkDeleteOpen}
          title="Delete federated credentials"
          description={`Delete ${selected.length} ${
            selected.length === 1
              ? "federated credential"
              : "federated credentials"
          }? Workloads that use them can no longer sign in, and the tokens they issued stop working at once.`}
          isPending={bulkDelete.isPending}
          onConfirm={() =>
            bulkDelete.mutate(selected, {
              onSuccess: (outcome) => {
                reportBulkOutcome({
                  outcome,
                  verb: "Deleted",
                  failureVerb: "delete",
                  noun: "federated credential",
                });
                setBulkDeleteOpen(false);
                if (outcome.failed.length === 0) clearSelection();
              },
            })
          }
          confirmLabel="Delete"
          pendingLabel="Deleting..."
        />
      </section>
    </BulkActionsScope>
  );
}

/**
 * The section as a detail page's tab: federated credentials need an
 * enterprise license, and without one the tab says so instead.
 */
export function FederatedCredentialsTab(
  props: React.ComponentProps<typeof FederatedCredentialsSection>,
) {
  const federationAvailable = useEnterpriseFeature("core");
  if (!federationAvailable) {
    return (
      <InlineNotice variant="info">
        <CircleAlert />
        <InlineNoticeText>
          {props.owner.kind === "serviceAccount"
            ? "Federated credentials need an enterprise license. They let a CI job sign in with its own OIDC token instead of an API key."
            : "Federated credentials need an enterprise license. They let a CI job sign in with its own OIDC token instead of the client secret."}
        </InlineNoticeText>
      </InlineNotice>
    );
  }
  return <FederatedCredentialsSection {...props} />;
}

// === Internal helpers

const ALL = "all";

/**
 * Shown once, right after a credential is added: the request a workload makes
 * with its OIDC token, the account's id already filled in. The same moment an
 * API key shows its example request.
 */
function CredentialAddedDialog({
  credential,
  owner,
  onClose,
}: {
  credential: FederatedCredential | null;
  owner: FederatedCredentialOwner;
  onClose: () => void;
}) {
  const docsUrl = getFrontendDocsUrl(DocsPage.PlatformWorkloadIdentity);
  const appName = useAppName();
  return (
    <FormDialog
      open={!!credential}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Federated credential added"
      size="medium"
    >
      <DialogBody className="space-y-2">
        <Label>
          {credential?.admits === "any_agent"
            ? "Sign in from the agent platform"
            : "Sign in from the workload"}
        </Label>
        <FieldDescription>
          {credential?.admits === "any_agent" ? (
            <span>
              The platform exchanges each agent&apos;s Workload Authorization
              Grant for a token at one of this client&apos;s MCP gateways, named
              in <code>resource</code>.
            </span>
          ) : owner.kind === "serviceAccount" ? (
            <span>
              Exchange the workload&apos;s OIDC token for an {appName} token,
              then send that as a Bearer token. A workload that cannot run the
              exchange, such as an Agent Substrate actor, can send its OIDC
              token itself as the Bearer token.
            </span>
          ) : (
            <span>
              Request an access token with the workload&apos;s OIDC token as the
              client assertion, in place of the client secret. Then call{" "}
              {appName} with that access token, as you would with the secret.
            </span>
          )}{" "}
          {docsUrl ? (
            <ExternalDocsLink href={docsUrl}>How it works</ExternalDocsLink>
          ) : null}
        </FieldDescription>
        <CopyableCode
          value={
            credential?.admits === "any_agent"
              ? grantCommand()
              : signInCommand(owner)
          }
          toastMessage="Request copied"
          className="break-all text-xs"
        />
      </DialogBody>
      <DialogStickyFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          Close
        </Button>
      </DialogStickyFooter>
    </FormDialog>
  );
}

/** How many extra claims a token must carry, with the claims on hover. */
function ClaimConditionsCell({
  conditions,
}: {
  conditions: Record<string, string>;
}) {
  const entries = Object.entries(conditions);
  if (entries.length === 0) {
    return <span className="text-muted-foreground">None</span>;
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="cursor-default underline decoration-dotted underline-offset-4">
          {entries.length} {entries.length === 1 ? "claim" : "claims"}
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-sm">
        <div className="space-y-0.5 font-mono text-xs">
          {entries.map(([claim, value]) => (
            <div key={claim} className="break-all">
              {claim} = {value}
            </div>
          ))}
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

type ConditionRow = { claim: string; value: string };

type Admits = FederatedCredential["admits"];

type FormValues = {
  name: string;
  /** Only for a new provider, named by its issuer. */
  issuer: string;
  admits: Admits;
  audience: string;
  subject: string;
  conditions: ConditionRow[];
  maxAgents: string;
};

/** The default agent limit of a credential that admits any agent. */
const DEFAULT_MAX_AGENTS = 1000;

type ProviderPreset = {
  id: string;
  label: string;
  issuer: string;
  subjectPlaceholder: string;
  claimsHint: string;
  logo: SimpleIcon | null;
};

const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: "github",
    label: "GitHub Actions",
    issuer: "https://token.actions.githubusercontent.com",
    subjectPlaceholder: "repo:my-org/my-repo:environment:production",
    claimsHint: "repository, ref, environment, job_workflow_ref",
    logo: siGithubactions,
  },
  {
    id: "gitlab",
    label: "GitLab.com",
    issuer: "https://gitlab.com",
    subjectPlaceholder:
      "project_path:my-group/my-project:ref_type:branch:ref:main",
    claimsHint: "project_path, ref, ref_protected, environment",
    logo: siGitlab,
  },
  {
    id: "google",
    label: "Google Cloud",
    issuer: "https://accounts.google.com",
    subjectPlaceholder: "Numeric unique ID of the Google service account",
    claimsHint: "email, azp",
    logo: siGooglecloud,
  },
  {
    // A cluster's issuer is its own URL, so this preset leaves it blank.
    id: "kubernetes",
    label: "Kubernetes",
    issuer: "",
    subjectPlaceholder: "system:serviceaccount:my-namespace:my-service-account",
    claimsHint: "any top-level claim of the token",
    logo: siKubernetes,
  },
  {
    // Each installation publishes its own issuer.
    id: "substrate",
    label: "Agent Substrate",
    issuer: "",
    subjectPlaceholder: "actor/my-atespace/my-actor",
    claimsHint: "none needed: the subject names one actor",
    logo: null,
  },
  {
    id: "other",
    label: "Another OIDC issuer",
    issuer: "",
    subjectPlaceholder: "The token's sub claim",
    claimsHint: "any top-level claim of the token",
    logo: null,
  },
];

/**
 * Which preset an issuer belongs to. Managed Kubernetes issuers (GKE, EKS,
 * AKS) are recognised by host, so a cluster's credential shows its logo.
 */
function presetForIssuer(issuer: string): ProviderPreset {
  const exact = PROVIDER_PRESETS.find((p) => p.issuer && p.issuer === issuer);
  if (exact) return exact;
  if (KUBERNETES_ISSUER_HOST.test(hostOf(issuer))) {
    return PROVIDER_PRESETS.find((p) => p.id === "kubernetes") ?? OTHER_PRESET;
  }
  return OTHER_PRESET;
}

const OTHER_PRESET = PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1];

const KUBERNETES_ISSUER_HOST =
  /^(container\.googleapis\.com|oidc\.eks\.[a-z0-9-]+\.amazonaws\.com|[a-z0-9.-]*\.oic\.prod-aks\.azure\.com|kubernetes\.default\.svc.*)$/;

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/** The provider's brand mark, or a neutral key for any other issuer. */
function ProviderLogo({
  preset,
  className,
}: {
  preset: ProviderPreset;
  className?: string;
}) {
  if (!preset.logo) {
    return (
      <KeyRound
        aria-hidden
        className={cn("size-4 shrink-0 text-muted-foreground", className)}
      />
    );
  }
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill={`#${preset.logo.hex}`}
      className={cn("size-4 shrink-0", className)}
    >
      <path d={preset.logo.path} />
    </svg>
  );
}

/**
 * Where a credential's tokens come from: one of the organization's workload
 * identity providers, or a well-known issuer that becomes one when the
 * credential is saved.
 */
type ProviderChoice =
  | { kind: "provider"; provider: ProviderSummary }
  | { kind: "preset"; preset: ProviderPreset };

type ProviderSummary = Pick<WorkloadIdentityProvider, "id" | "name" | "issuer">;

function choiceValue(choice: ProviderChoice): string {
  return choice.kind === "provider"
    ? `provider:${choice.provider.id}`
    : `preset:${choice.preset.id}`;
}

function FederatedCredentialDialog({
  owner,
  credential,
  open,
  onOpenChange,
  onAdded,
}: {
  owner: FederatedCredentialOwner;
  credential: FederatedCredential | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called with a newly added credential (not on edit). */
  onAdded: (credential: FederatedCredential) => void;
}) {
  const save = useSaveFederatedCredential(owner);
  const { data: canReadProviders } = useHasPermissions({
    identityProvider: ["read"],
  });
  const { data: providers } = useWorkloadIdentityProviders({
    enabled: open && !!canReadProviders,
  });
  const choices = useMemo(
    () => providerChoices({ providers: providers ?? [], credential }),
    [providers, credential],
  );
  const form = useForm<FormValues>({
    defaultValues: credential
      ? {
          name: credential.name,
          issuer: "",
          admits: credential.admits,
          audience: credential.audience ?? defaultAudience(),
          subject: credential.subject ?? "",
          conditions: Object.entries(credential.claimConditions).map(
            ([claim, value]) => ({ claim, value }),
          ),
          maxAgents: String(credential.maxAgents ?? DEFAULT_MAX_AGENTS),
        }
      : {
          name: "",
          issuer: PROVIDER_PRESETS[0].issuer,
          admits: "subject",
          audience: defaultAudience(),
          subject: "",
          conditions: [],
          maxAgents: String(DEFAULT_MAX_AGENTS),
        },
  });
  // A new credential starts on the organization's first provider, or on the
  // first well-known issuer when there is none yet.
  const [picked, setPicked] = useState<string | null>(
    credential ? `provider:${credential.providerId}` : null,
  );
  const choice =
    choices.find((c) => choiceValue(c) === picked) ??
    choices.find((c) => c.kind === "provider") ??
    choices.find((c) => c.kind === "preset");
  const preset =
    choice?.kind === "preset"
      ? choice.preset
      : presetForIssuer(choice?.provider.issuer ?? "");
  const admits = form.watch("admits");
  const anyAgent = admits === "any_agent";

  const handleSubmit = form.handleSubmit(async (values) => {
    if (!choice) return;
    const body: FederatedCredentialBody = {
      name: values.name.trim(),
      ...(choice.kind === "provider"
        ? { providerId: choice.provider.id }
        : { issuer: values.issuer.trim() }),
      admits: values.admits,
      audience: anyAgent ? null : values.audience.trim(),
      subject: anyAgent ? null : values.subject.trim(),
      claimConditions: Object.fromEntries(
        values.conditions
          .filter((row) => row.claim.trim())
          .map((row) => [row.claim.trim(), row.value.trim()]),
      ),
      maxAgents: anyAgent ? Number(values.maxAgents) : null,
    };
    const saved = await save
      .mutateAsync({ credentialId: credential?.id, body })
      // Errors were toasted; keep the dialog open to fix them.
      .catch(() => null);
    if (!saved) return;
    onOpenChange(false);
    if (!credential) onAdded(saved);
  });

  const isComplete =
    form.watch("name").trim() &&
    choice &&
    (choice.kind === "provider" || form.watch("issuer").trim()) &&
    (anyAgent
      ? Number(form.watch("maxAgents")) >= 1
      : form.watch("audience").trim() && form.watch("subject").trim());

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title={
        credential ? "Edit federated credential" : "Add federated credential"
      }
      description={
        anyAgent
          ? "An agent is admitted when its platform signed its grant and every condition matches."
          : "Tokens are trusted only when the issuer, audience, subject, and every condition match exactly."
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
            <Label htmlFor="federated-credential-name">Name</Label>
            <Input
              id="federated-credential-name"
              placeholder={anyAgent ? "Acme agents" : "infra apply on main"}
              {...form.register("name", { required: true })}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="federated-credential-provider">
              Workload identity provider
            </Label>
            <Select
              value={choice ? choiceValue(choice) : undefined}
              onValueChange={(value) => {
                const next = choices.find((c) => choiceValue(c) === value);
                if (!next) return;
                setPicked(value);
                if (next.kind === "preset")
                  form.setValue("issuer", next.preset.issuer, {
                    shouldDirty: true,
                  });
              }}
            >
              <SelectTrigger
                id="federated-credential-provider"
                className="w-full"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {choices.some((c) => c.kind === "provider") && (
                  <SelectGroup>
                    <SelectLabel>Your providers</SelectLabel>
                    {choices.map((c) =>
                      c.kind === "provider" ? (
                        <SelectItem key={choiceValue(c)} value={choiceValue(c)}>
                          <span className="flex items-center gap-2">
                            <ProviderLogo
                              preset={presetForIssuer(c.provider.issuer)}
                            />
                            {c.provider.name}
                          </span>
                        </SelectItem>
                      ) : null,
                    )}
                  </SelectGroup>
                )}
                <SelectGroup>
                  <SelectLabel>Add a provider</SelectLabel>
                  {choices.map((c) =>
                    c.kind === "preset" ? (
                      <SelectItem key={choiceValue(c)} value={choiceValue(c)}>
                        <span className="flex items-center gap-2">
                          <ProviderLogo preset={c.preset} />
                          {c.preset.label}
                        </span>
                      </SelectItem>
                    ) : null,
                  )}
                </SelectGroup>
              </SelectContent>
            </Select>
            {choice?.kind === "provider" && (
              <FieldDescription>
                Issuer{" "}
                <code className="break-all">{choice.provider.issuer}</code>. Its
                signing keys are set under Settings → Identity Providers →
                Workload Identity.
              </FieldDescription>
            )}
          </div>
          {choice?.kind === "preset" && (
            <div className="space-y-2">
              <Label htmlFor="federated-credential-issuer">Issuer URL</Label>
              <Input
                id="federated-credential-issuer"
                placeholder="https://oidc.example.com"
                {...form.register("issuer")}
              />
              <FieldDescription>
                The token&apos;s <code>iss</code> claim, exactly. It must be a
                public https URL that serves an OIDC discovery document. Saving
                adds it as a workload identity provider.
              </FieldDescription>
            </div>
          )}
          {owner.kind === "oauthClient" && (
            <div className="space-y-2">
              <Label>Admits</Label>
              <RadioGroup
                value={admits}
                onValueChange={(value) =>
                  form.setValue("admits", value as Admits, {
                    shouldDirty: true,
                  })
                }
                className="gap-2"
              >
                <AdmitsCard
                  value="subject"
                  title="One workload"
                  description="A CI job or service whose OIDC token names it, in place of the client secret."
                />
                <AdmitsCard
                  value="any_agent"
                  title="Any agent it vouches for"
                  description="Agents whose platform signs them a Workload Authorization Grant, each listed here the first time it signs in."
                />
              </RadioGroup>
            </div>
          )}
          {anyAgent ? (
            <div className="space-y-2">
              <Label htmlFor="federated-credential-max-agents">
                Agent limit
              </Label>
              <Input
                id="federated-credential-max-agents"
                type="number"
                min={1}
                className="w-32"
                {...form.register("maxAgents")}
              />
              <FieldDescription>
                How many different agents this credential may admit.
              </FieldDescription>
            </div>
          ) : (
            <>
              <div className="space-y-2">
                <Label htmlFor="federated-credential-audience">Audience</Label>
                <Input
                  id="federated-credential-audience"
                  {...form.register("audience")}
                />
                <FieldDescription>
                  A value the token&apos;s <code>aud</code> claim must contain.
                  Request the token with this audience.
                </FieldDescription>
              </div>
              <div className="space-y-2">
                <Label htmlFor="federated-credential-subject">Subject</Label>
                <Input
                  id="federated-credential-subject"
                  placeholder={preset.subjectPlaceholder}
                  className="font-mono text-sm"
                  {...form.register("subject")}
                />
                <FieldDescription>
                  The token&apos;s <code>sub</code> claim, exactly. Wildcards
                  are not supported.
                </FieldDescription>
              </div>
            </>
          )}
          <ClaimConditionsField
            form={form}
            hint={
              anyAgent
                ? "a claim that marks your tenant on a shared platform, such as tenant"
                : preset.claimsHint
            }
          />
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
            <span>{credential ? "Save" : "Add"}</span>
          </Button>
        </DialogStickyFooter>
      </DialogForm>
    </FormDialog>
  );
}

function AdmitsCard({
  value,
  title,
  description,
}: {
  value: Admits;
  title: string;
  description: string;
}) {
  const id = `federated-credential-admits-${value}`;
  return (
    <Label
      htmlFor={id}
      className={cn(
        "flex cursor-pointer items-start gap-2.5 rounded-md p-3 font-normal",
        radioCardClass(),
      )}
    >
      <RadioGroupItem id={id} value={value} className="mt-0.5" />
      <span className="space-y-0.5">
        <span className="block text-sm font-medium">{title}</span>
        <span className="block text-xs text-muted-foreground">
          {description}
        </span>
      </span>
    </Label>
  );
}

/**
 * The organization's providers, then the well-known issuers none of them
 * already names. A caller who may not list providers still sees the one the
 * credential being edited trusts.
 */
function providerChoices(params: {
  providers: WorkloadIdentityProvider[];
  credential: FederatedCredential | null;
}): ProviderChoice[] {
  const { providers, credential } = params;
  const own: ProviderSummary[] = [...providers].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  if (credential && !own.some((p) => p.id === credential.providerId)) {
    own.unshift({
      id: credential.providerId,
      name: issuerLabel(credential.issuer),
      issuer: credential.issuer,
    });
  }
  const issuers = new Set(own.map((p) => p.issuer));
  return [
    ...own.map((provider) => ({ kind: "provider" as const, provider })),
    ...PROVIDER_PRESETS.filter(
      (preset) => !preset.issuer || !issuers.has(preset.issuer),
    ).map((preset) => ({ kind: "preset" as const, preset })),
  ];
}

/** The agents an "any agent" credential admitted, each removable. */
function AgentsDialog({
  oauthClientId,
  credential,
  canUpdate,
  onClose,
}: {
  oauthClientId: string;
  credential: FederatedCredential | null;
  canUpdate: boolean;
  onClose: () => void;
}) {
  const scope = { oauthClientId, credentialId: credential?.id };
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
      open={!!credential}
      onOpenChange={(open) => !open && onClose()}
      title={credential ? `Agents of ${credential.name}` : "Agents"}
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
            resetPageKey={credential?.id ?? ""}
            columns={columns}
            data={data ?? []}
            getRowId={(row) => row.id}
            isLoading={isPending && !!credential}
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

function ClaimConditionsField({
  form,
  hint,
}: {
  form: UseFormReturn<FormValues>;
  hint: string;
}) {
  const { fields, append, remove } = useFieldArray({
    control: form.control,
    name: "conditions",
  });
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <Label>Claim conditions</Label>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Add condition"
          title="Add condition"
          onClick={() => append({ claim: "", value: "" })}
        >
          <Plus className="h-4 w-4" />
        </Button>
      </div>
      <FieldDescription>
        Optional. Each claim must equal its value exactly. Common claims: {hint}
        .
      </FieldDescription>
      {fields.map((field, index) => (
        <div key={field.id} className="flex items-center gap-2">
          <Input
            aria-label={`Claim ${index + 1}`}
            placeholder="repository"
            className="font-mono text-sm"
            {...form.register(`conditions.${index}.claim`)}
          />
          <Input
            aria-label={`Value ${index + 1}`}
            placeholder="my-org/my-repo"
            className="font-mono text-sm"
            {...form.register(`conditions.${index}.value`)}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Remove condition ${index + 1}`}
            onClick={() => remove(index)}
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      ))}
    </div>
  );
}

/** The provider's name, or the issuer's host for any other issuer. */
function providerLabel(issuer: string): string {
  const preset = presetForIssuer(issuer);
  return preset === OTHER_PRESET ? issuerLabel(issuer) : preset.label;
}

function issuerLabel(issuer: string): string {
  const preset = PROVIDER_PRESETS.find((p) => p.issuer === issuer);
  if (preset) return preset.label;
  try {
    return new URL(issuer).host;
  } catch {
    return issuer;
  }
}

/** This deployment's own URL: a value nothing else would ask a CI token for. */
function defaultAudience(): string {
  if (typeof window === "undefined") return "";
  return window.location.origin;
}

/** The request an agent platform makes with an agent's grant. */
function grantCommand(): string {
  const origin =
    typeof window === "undefined"
      ? "https://your-host"
      : window.location.origin;
  return [
    `curl -s ${origin}/api/auth/oauth2/token`,
    "-d grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer",
    '-d assertion="$GRANT"',
    `-d resource=${origin}/v1/mcp/$GATEWAY_ID`,
  ].join(" ");
}

/** The request a workload makes with its OIDC token, the owner filled in. */
function signInCommand(owner: FederatedCredentialOwner): string {
  const origin =
    typeof window === "undefined"
      ? "https://your-host"
      : window.location.origin;
  if (owner.kind === "oauthClient")
    return [
      `curl -s ${origin}/api/auth/oauth2/token`,
      "-d grant_type=client_credentials",
      `-d client_id=${owner.clientId}`,
      "-d client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      '-d client_assertion="$OIDC_TOKEN"',
    ].join(" ");
  return [
    `curl -s ${origin}/api/workload-identity/token`,
    "-d grant_type=urn:ietf:params:oauth:grant-type:token-exchange",
    "-d subject_token_type=urn:ietf:params:oauth:token-type:jwt",
    '-d subject_token="$OIDC_TOKEN"',
    `-d service_account_id=${owner.id}`,
  ].join(" ");
}
