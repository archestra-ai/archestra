"use client";

import { DocsPage, getDocsUrl } from "@archestra/shared";
import {
  Boxes,
  Lock,
  MoreHorizontal,
  Pencil,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { DeleteEnvironmentDialog } from "@/app/mcp/registry/_parts/delete-environment-dialog";
import {
  ENVIRONMENT_CREATE_PARAM,
  ENVIRONMENT_DEFAULT_VALUE,
  ENVIRONMENT_EDIT_PARAM,
  ENVIRONMENT_SECTION_PARAM,
} from "@/app/mcp/registry/_parts/environment-edit-link";
import { ResourceListActions } from "@/components/kit/access/resource-list-actions";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { Input } from "@/components/kit/field";
import { LoadError } from "@/components/kit/load-error";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import { Notice } from "@/components/kit/notice";
import { RowList, RowListAdd, RowListItem } from "@/components/kit/row-list";
import { Section, SectionStack } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { Tooltip } from "@/components/kit/tooltip";
import { Truncate } from "@/components/kit/truncate";
import Link from "@/components/link";
import { useEgressModeLabel } from "@/components/network-policy-fields";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import {
  type EnvironmentWithAssignedCount,
  useEnvironments,
  useK8sCapabilities,
} from "@/lib/environment.query";
import {
  iacManagedLockReason,
  useIacManagedLabel,
} from "@/lib/hooks/use-iac-managed-lock";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useOrchestrator } from "@/lib/mcp/use-orchestrator";
import { useRouter, useSearchParams } from "@/lib/navigation";
import {
  useDefaultEnvironment,
  useOrganization,
  useUpdateWorkloadPlacement,
} from "@/lib/organization.query";
import { DocsButton, SettingsFrame } from "../_parts/settings-frame";
import { ENVIRONMENTS_HREF, environmentHref } from "./_parts/links";
import { NeedsKubernetes } from "./_parts/needs-kubernetes";
import { ResourceDefaultsSection } from "./_parts/resource-defaults-section";
import { WorkloadPlacementSection } from "./_parts/workload-placement-section";

/** A search box appears once the list is longer than this. */
const SEARCH_FROM = 10;

/**
 * Settings → Environments: the environments MCP servers, agents and
 * gateways run in, then the organization's defaults for them. The Default
 * environment leads the list. Each row opens the environment's page, where
 * it is edited in place.
 */
export default function NextEnvironmentsPage() {
  usePageTitle("Environments");
  const router = useRouter();
  const searchParams = useSearchParams();
  const { data: canEdit } = useHasPermissions({ environment: ["update"] });
  const { data: canCreate } = useHasPermissions({ environment: ["create"] });
  const { data: canDelete } = useHasPermissions({ environment: ["delete"] });
  const query = useEnvironments();
  const environments = useMemo(
    () => query.data?.environments ?? [],
    [query.data?.environments],
  );
  const defaultEnvironment = useDefaultEnvironment();
  const { isDocker } = useOrchestrator();
  const { data: organization } = useOrganization();
  const updatePlacement = useUpdateWorkloadPlacement();
  const nodePlacements = useFeature("nodePlacements") || [];
  const workloadNamespaces = useFeature("workloadNamespaces") || [];
  const { data: capabilities } = useK8sCapabilities(canEdit === true);
  const iacManagedLabel = useIacManagedLabel();

  // Links to the old dialogs (`?edit=<id>`, `?create`) open the pages that
  // replaced them.
  const editParam = searchParams.get(ENVIRONMENT_EDIT_PARAM);
  const createParam = searchParams.has(ENVIRONMENT_CREATE_PARAM);
  const sectionParam = searchParams.get(ENVIRONMENT_SECTION_PARAM);
  useEffect(() => {
    if (editParam)
      router.replace(
        environmentHref(
          editParam,
          sectionParam === "egress" ? "egress" : undefined,
        ),
      );
    else if (createParam) router.replace(`${ENVIRONMENTS_HREF}/new`);
  }, [editParam, createParam, sectionParam, router]);

  const [search, setSearch] = useState("");
  const rows: Row[] = useMemo(() => {
    const all: Row[] = [
      {
        kind: "default",
        id: ENVIRONMENT_DEFAULT_VALUE,
        name: defaultEnvironment.name,
        namespace: defaultEnvironment.namespace,
        networkPolicy: defaultEnvironment.networkPolicy,
      },
      ...environments.map((environment) => ({
        ...environment,
        kind: "environment" as const,
      })),
    ];
    const term = search.trim().toLowerCase();
    return term
      ? all.filter(
          (row) =>
            row.name.toLowerCase().includes(term) ||
            (!isDocker && row.namespace?.toLowerCase().includes(term)),
        )
      : all;
  }, [defaultEnvironment, environments, search, isDocker]);
  const [deleting, setDeleting] = useState<EnvironmentRow | null>(null);
  const loading = query.isPending && query.fetchStatus !== "idle";

  return (
    <SettingsFrame
      title="Environments"
      actions={
        <>
          <DocsButton
            href={getDocsUrl(DocsPage.PlatformEnvironments)}
            label="How environments work"
          />
          <ResourceListActions resource="environment" />
        </>
      }
    >
      <SectionStack>
        {capabilities?.networkPolicy?.enforcementStatus ===
          "verified-not-enforced" && (
          <Notice tone="warning" title="Network rules aren't enforced">
            Your cluster doesn't enforce NetworkPolicy, so MCP servers, agents
            and code sandboxes can reach any address, whatever the{" "}
            <DocsLink href={BUILT_IN_POLICY_DOCS_URL}>default policy</DocsLink>{" "}
            says.{" "}
            <DocsLink href={NETWORK_ENFORCEMENT_DOCS_URL}>
              How to turn it on
            </DocsLink>
          </Notice>
        )}
        <Section title="Environments">
          {query.isLoadingError ? (
            <LoadError
              title="Couldn't load environments"
              error={query.error}
              onRetry={() => void query.refetch()}
            />
          ) : loading ? (
            <Skeleton className="h-36 w-full" />
          ) : (
            <div className="space-y-3">
              {environments.length >= SEARCH_FROM && (
                <Input
                  type="search"
                  aria-label="Search environments"
                  placeholder={
                    isDocker ? "Search by name" : "Search by name or namespace"
                  }
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              )}
              <RowList
                aria-label="Environments"
                empty="No environments match your search."
                add={
                  <Tooltip
                    content={
                      canCreate === false
                        ? "You don't have permission to add environments"
                        : null
                    }
                  >
                    <RowListAdd
                      aria-disabled={canCreate === false || undefined}
                      onClick={() => {
                        if (canCreate !== false)
                          router.push(`${ENVIRONMENTS_HREF}/new`);
                      }}
                    >
                      Add environment
                    </RowListAdd>
                  </Tooltip>
                }
              >
                {rows.map((row) => (
                  <EnvironmentListRow
                    key={row.id}
                    row={row}
                    canDelete={canDelete === true}
                    lockedReason={
                      row.kind === "environment"
                        ? iacManagedLockReason(row.labels, iacManagedLabel)
                        : undefined
                    }
                    onEdit={() => router.push(environmentHref(row.id))}
                    onDelete={() =>
                      row.kind === "environment" && setDeleting(row)
                    }
                  />
                ))}
              </RowList>
            </div>
          )}
        </Section>
        {/* With no environment to choose, everything lands in Default. */}
        {environments.length > 0 && (
          <ResourceDefaultsSection canEdit={canEdit === true} />
        )}
        {/* Shown when the deployment gives a choice: a node pool, or a
            second namespace besides the platform's own. */}
        {!isDocker &&
          (nodePlacements.length > 0 || workloadNamespaces.length > 1) && (
            <WorkloadPlacementSection canEdit={canEdit === true} />
          )}
        {isDocker && organization?.mcpServerPlacement && (
          <Section title="Kubernetes defaults">
            <NeedsKubernetes
              setting={`Default node pool ${organization.mcpServerPlacement}`}
              onRemove={() =>
                updatePlacement.mutate({ mcpServerPlacement: null })
              }
              disabled={canEdit !== true || updatePlacement.isPending}
            />
          </Section>
        )}
      </SectionStack>
      {deleting && (
        <DeleteEnvironmentDialog
          key={deleting.id}
          target={deleting}
          onClose={() => setDeleting(null)}
        />
      )}
    </SettingsFrame>
  );
}

// === Internal helpers

type NetworkPolicy = NonNullable<EnvironmentWithAssignedCount["networkPolicy"]>;

type EnvironmentRow = EnvironmentWithAssignedCount & { kind: "environment" };

/** The Default environment is the organization's, not a row of its own. */
type Row =
  | {
      kind: "default";
      id: string;
      name: string;
      namespace: string | null;
      networkPolicy: NetworkPolicy | null;
    }
  | EnvironmentRow;

/**
 * One environment: its name, then its namespace, node pool and network
 * egress on one grey line. The row opens the environment's page.
 */
function EnvironmentListRow({
  row,
  canDelete,
  lockedReason,
  onEdit,
  onDelete,
}: {
  row: Row;
  canDelete: boolean;
  lockedReason: string | undefined;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { isDocker } = useOrchestrator();
  const egressModeLabel = useEgressModeLabel();
  const runtimeEnabled = useFeature("orchestratorK8sRuntime");
  const orchestratorNamespace = useFeature("orchestratorK8sNamespace");
  const nodePlacements = useFeature("nodePlacements") || [];
  // Without its own, an environment uses the organization's MCP server
  // namespace, then the platform's.
  const defaultEnvironment = useDefaultEnvironment();
  const namespace = isDocker
    ? null
    : (row.namespace ??
      defaultEnvironment.namespace ??
      (runtimeEnabled ? orchestratorNamespace : null));
  const placement =
    row.kind === "environment" && !isDocker ? row.placement : null;
  const placementMissing =
    placement !== null &&
    !nodePlacements.some(({ name }) => name === placement);
  const deleteReason =
    lockedReason ??
    (row.kind === "environment" && row.builtIn
      ? "Runs the built-in SRE agent, so it can't be deleted"
      : row.kind === "environment" && row.assignedCatalogCount > 0
        ? "Move its MCP servers out before deleting it"
        : canDelete
          ? null
          : "Your role can't delete environments");
  return (
    <RowListItem
      href={environmentHref(row.id)}
      icon={<Boxes aria-hidden />}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <Truncate>{row.name}</Truncate>
          {row.kind === "default" && row.name !== "Default" && (
            <Chip>Default</Chip>
          )}
          {row.kind === "environment" && row.builtIn && <Chip>Built in</Chip>}
        </span>
      }
      description={
        <Truncate>
          {namespace && <span className="font-mono">{namespace}</span>}
          {namespace && <span> · </span>}
          {placement && (
            <>
              <span className="font-mono">{placement}</span>
              <span> · </span>
            </>
          )}
          <span>
            {isDocker
              ? egressModeLabel(
                  // Without its own, the organization's; without that, open.
                  (row.networkPolicy ?? defaultEnvironment.networkPolicy)
                    ?.egressMode ?? "unrestricted",
                )
              : row.networkPolicy
                ? egressModeLabel(row.networkPolicy.egressMode)
                : "Built-in egress policy"}
          </span>
        </Truncate>
      }
      trailing={
        <>
          {placementMissing && (
            <Tooltip content="This deployment no longer has this node pool. Agent runs and MCP servers here are refused until you choose another.">
              <TriangleAlert
                aria-label="Node pool not available"
                className="size-3.5 shrink-0 text-warning-icon"
              />
            </Tooltip>
          )}
          {lockedReason && (
            <Tooltip content={lockedReason}>
              <Lock
                aria-label="Managed as code"
                className="size-3.5 shrink-0 text-muted-foreground"
              />
            </Tooltip>
          )}
          {row.kind === "environment" && (
            <Menu>
              <MenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  icon
                  className="text-muted-foreground"
                  aria-label={`Actions for ${row.name}`}
                >
                  <MoreHorizontal aria-hidden />
                </Button>
              </MenuTrigger>
              <MenuContent align="end">
                <MenuItem icon={<Pencil />} onSelect={onEdit}>
                  Edit
                </MenuItem>
                <MenuItem
                  destructive
                  icon={<Trash2 />}
                  reason={deleteReason}
                  onSelect={onDelete}
                >
                  Delete
                </MenuItem>
              </MenuContent>
            </Menu>
          )}
        </>
      }
    />
  );
}

function DocsLink({
  href,
  children,
}: {
  href: string;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="underline underline-offset-2"
    >
      {children}
    </Link>
  );
}

const BUILT_IN_POLICY_DOCS_URL = getDocsUrl(
  DocsPage.PlatformEnvironments,
  "built-in-default-policy",
);
const NETWORK_ENFORCEMENT_DOCS_URL = getDocsUrl(
  DocsPage.PlatformDeploymentNetworking,
  "enforce-workload-egress",
);
