// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
"use client";

import { DocsPage } from "@archestra/shared";
import { Bot, Lock, MoreHorizontal, Plus, Trash2 } from "lucide-react";
import { Fragment, useState } from "react";
import { Button } from "@/components/kit/button";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { Skeleton } from "@/components/kit/skeleton";
import {
  TABLE_ROW_ACTION_CLASS,
  Table,
  TableBody,
  TableCard,
  TableHeader,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import { Truncate } from "@/components/kit/truncate";
import Link from "@/components/link";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import { useRouter } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import {
  useDeleteWorkloadIdentityProvider,
  useWorkloadIdentityProviders,
  type WorkloadIdentityProvider,
} from "@/lib/workload-identity-provider.query";
import {
  identityProviderTabs,
  WORKLOAD_IDENTITY_HREF,
  workloadIdentityProviderHref,
} from "./identity-provider-links";

/** Columns leave as the card narrows, least useful first. */
const COLUMN = {
  trustedBy: "hidden w-[208px] @[36rem]:table-cell",
  keys: "hidden w-[144px] @[46rem]:table-cell",
};

/**
 * The token issuers the organization trusts: CI systems, clusters and agent
 * platforms. A service account's or OAuth client's federated credential
 * names one and says which of its workloads or agents may sign in. Each row
 * opens the provider's page, where it is edited.
 */
export function WorkloadIdentityList({ disabled }: { disabled: boolean }) {
  const router = useRouter();
  const query = useWorkloadIdentityProviders({ enabled: !disabled });
  const providers = query.data ?? [];
  const { data: canCreate } = useHasPermissions({
    identityProvider: ["create"],
  });
  const { data: canDelete } = useHasPermissions({
    identityProvider: ["delete"],
  });
  const remove = useDeleteWorkloadIdentityProvider();
  const [deleting, setDeleting] = useState<WorkloadIdentityProvider | null>(
    null,
  );
  const docsUrl = getFrontendDocsUrl(DocsPage.PlatformWorkloadIdentity);
  const refused = disabled || canCreate === false;

  const addButton = (
    <Tooltip
      content={
        disabled
          ? "Needs an enterprise license"
          : canCreate === false
            ? "Your role can't add identity providers"
            : null
      }
    >
      <Button
        type="button"
        variant="primary"
        aria-disabled={refused || undefined}
        onClick={() => {
          if (!refused) router.push(`${WORKLOAD_IDENTITY_HREF}/new`);
        }}
      >
        <Plus aria-hidden />
        Add provider
      </Button>
    </Tooltip>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title="Identity providers"
        tabs={identityProviderTabs("workload-identity")}
        actions={
          <>
            {docsUrl && (
              <Button variant="ghost" asChild>
                <a href={docsUrl} target="_blank" rel="noreferrer">
                  Docs
                </a>
              </Button>
            )}
            {addButton}
          </>
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "space-y-3")}>
        {disabled ? (
          <EmptyCard
            icon={Lock}
            title="Workload identity needs an enterprise license"
            description="With one, service accounts and OAuth clients can accept tokens from CI systems, clusters and agent platforms."
          />
        ) : query.isLoadingError ? (
          <LoadError
            title="Couldn't load workload identity providers"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : !query.isPending && providers.length === 0 ? (
          <EmptyCard
            icon={Bot}
            title="Add your first workload identity provider"
            description="A CI system, cluster or agent platform whose tokens service accounts and OAuth clients accept. Adding a federated credential by issuer adds it here too."
            action={addButton}
          />
        ) : (
          <TableCard aria-busy={query.isPending || undefined}>
            <Table>
              <TableHeader>
                <Th>Name</Th>
                <Th className={COLUMN.trustedBy}>Trusted by</Th>
                <Th className={COLUMN.keys}>Signing keys</Th>
                <Th className="w-[56px]">
                  <span className="sr-only">Actions</span>
                </Th>
              </TableHeader>
              <TableBody>
                {query.isPending
                  ? [0, 1, 2].map((index) => (
                      <Tr key={index}>
                        <Td>
                          <Skeleton className="h-4 w-48" />
                        </Td>
                        <Td className={COLUMN.trustedBy} />
                        <Td className={COLUMN.keys} />
                        <Td />
                      </Tr>
                    ))
                  : providers.map((provider) => (
                      <Tr key={provider.id}>
                        <Td>
                          <Link
                            href={workloadIdentityProviderHref(provider.id)}
                            className="block min-w-0 rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60"
                          >
                            <Truncate className="font-medium text-strong">
                              {provider.name}
                            </Truncate>
                            <Truncate className="font-mono text-xs text-muted-foreground">
                              {provider.issuer}
                            </Truncate>
                          </Link>
                        </Td>
                        <Td className={COLUMN.trustedBy}>
                          <TrustedBy provider={provider} />
                        </Td>
                        <Td
                          className={cn(COLUMN.keys, "text-muted-foreground")}
                        >
                          <Truncate>{keySourceSummary(provider)}</Truncate>
                        </Td>
                        <Td actions className="pr-4">
                          <div
                            className={cn(
                              "flex justify-end",
                              TABLE_ROW_ACTION_CLASS,
                            )}
                          >
                            <Menu>
                              <MenuTrigger asChild>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  icon
                                  aria-label={`Actions for ${provider.name}`}
                                >
                                  <MoreHorizontal aria-hidden />
                                </Button>
                              </MenuTrigger>
                              <MenuContent align="end">
                                <MenuItem
                                  destructive
                                  icon={<Trash2 />}
                                  reason={
                                    canDelete === false
                                      ? "Your role can't delete identity providers"
                                      : provider.trustedBy.length > 0
                                        ? "Delete the federated credentials that trust it first"
                                        : null
                                  }
                                  onSelect={() => setDeleting(provider)}
                                >
                                  Delete
                                </MenuItem>
                              </MenuContent>
                            </Menu>
                          </div>
                        </Td>
                      </Tr>
                    ))}
              </TableBody>
            </Table>
          </TableCard>
        )}
      </div>
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={`Delete ${deleting?.name ?? "workload identity provider"}?`}
        description="No credential trusts it, so nothing stops working."
        isPending={remove.isPending}
        onConfirm={() => {
          if (!deleting) return;
          remove.mutate(deleting.id, { onSuccess: () => setDeleting(null) });
        }}
      />
    </div>
  );
}

/** Where the provider's signing keys come from, in a few words. */
export function keySourceSummary(provider: WorkloadIdentityProvider): string {
  if (provider.keySource === "inline_jwks") {
    const count = provider.jwks?.keys.length ?? 0;
    return `Pasted, ${count} ${count === 1 ? "key" : "keys"}`;
  }
  return provider.keySource === "jwks_url" ? "JWK Set URL" : "Issuer metadata";
}

/** Where a federated credential that trusts a provider is managed. */
export function trustedByHref(
  owner: WorkloadIdentityProvider["trustedBy"][number],
): string {
  return `${
    owner.kind === "serviceAccount"
      ? "/settings/service-accounts"
      : "/settings/oauth-clients"
  }/${owner.id}?tab=federated-credentials`;
}

/** The service accounts and OAuth clients whose credentials name it. */
function TrustedBy({ provider }: { provider: WorkloadIdentityProvider }) {
  if (provider.trustedBy.length === 0) {
    return <span className="text-muted-foreground">Nothing yet</span>;
  }
  return (
    <Truncate>
      {provider.trustedBy.map((owner, index) => (
        <Fragment key={`${owner.kind}:${owner.id}`}>
          {index > 0 && <span>, </span>}
          <Link href={trustedByHref(owner)} className="hover:underline">
            {owner.name}
          </Link>
        </Fragment>
      ))}
    </Truncate>
  );
}
