"use client";

import {
  getRoleDisplayName,
  PredefinedRoleNameSchema,
} from "@archestra/shared";
import { ShieldCheck } from "lucide-react";
import { Chip } from "@/components/kit/chip";
import { LoadError } from "@/components/kit/load-error";
import { CardRow, RowCard } from "@/components/kit/row-card";
import { Section } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { Tooltip } from "@/components/kit/tooltip";
import { useSession } from "@/lib/auth/auth.query";
import { usePermissionSources } from "@/lib/auth/permission-sources.query";
import dynamic from "@/lib/dynamic";
import { useActiveMemberRole } from "@/lib/organization.query";
import { useTeamAccess } from "@/lib/teams/team-access";
import { useMyTeams } from "@/lib/teams/team.query";

const PermissionsRow = dynamic(
  () =>
    // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
    import("./permissions-row.ee").then((m) => ({
      default: m.PermissionsRow,
    })),
  {
    loading: () => (
      <CardRow label="Permissions" value={<Skeleton className="h-5 w-32" />} />
    ),
  },
);

/**
 * What you have in the organization: your roles, your teams, and the
 * permissions they add up to. Read-only: an admin assigns them. Teams are
 * often made from chat and their settings are admin-only, so this is where
 * a member sees which teams they're in.
 */
export function AccessSection() {
  return (
    <Section title="Access">
      <RowCard>
        <CardRow label="Roles" wrap value={<RolesValue />} />
        <CardRow label="Teams" wrap value={<TeamsValue />} />
        <PermissionsRow />
      </RowCard>
    </Section>
  );
}

/**
 * The roles held directly, then the ones a team passes on. A role held both
 * ways is listed once, as held directly.
 */
function RolesValue() {
  const { data: session, isPending: isSessionPending } = useSession();
  const hasOrganization = !!session?.session?.activeOrganizationId;
  const { data: role, isPending: isRolePending } = useActiveMemberRole();
  const {
    data: sources,
    isPending: isSourcesPending,
    isLoadingError: isSourcesError,
    refetch,
  } = usePermissionSources();

  // The role query never runs for someone with no active organization, so
  // its wait only counts when there is an organization to hold a role in.
  if (
    isSessionPending ||
    (hasOrganization && (isRolePending || isSourcesPending))
  ) {
    return <Skeleton className="h-6 w-24" />;
  }

  const direct = (role ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const viaTeam = (sources ?? []).filter(
    (source) => source.team && !direct.includes(source.role),
  );

  if (direct.length === 0 && viaTeam.length === 0 && !isSourcesError) {
    return <span>None</span>;
  }

  return (
    <div className="space-y-2">
      {(direct.length > 0 || viaTeam.length > 0) && (
        <ul aria-label="Your roles" className="flex flex-wrap gap-2">
          {direct.map((value) => (
            <li key={value}>
              <RoleChip role={value} />
            </li>
          ))}
          {viaTeam.map((source) => (
            <li key={`${source.role}:${source.team?.id}`}>
              <RoleChip role={source.role} team={source.team?.name} />
            </li>
          ))}
        </ul>
      )}
      {isSourcesError && (
        <LoadError
          variant="inline"
          title="Couldn't load the roles your teams give you"
          onRetry={() => void refetch()}
        />
      )}
    </div>
  );
}

function RoleChip({ role, team }: { role: string; team?: string }) {
  const builtIn = PredefinedRoleNameSchema.safeParse(role).success;
  return (
    <Tooltip content={builtIn ? "Built-in role" : "Custom role"}>
      <Chip tone="muted" tabIndex={0}>
        {getRoleDisplayName(role)}
        {team && <span className="text-muted-foreground"> through {team}</span>}
      </Chip>
    </Tooltip>
  );
}

const MANAGES_HINT = "You can edit this team.";

function TeamsValue() {
  // isLoadingError, not isError: a failed background refetch keeps the last
  // good list on screen.
  const { data: teams, isPending, isLoadingError, refetch } = useMyTeams();
  const teamAccess = useTeamAccess();

  if (isLoadingError) {
    return (
      <LoadError
        variant="inline"
        title="Couldn't load your teams"
        onRetry={() => void refetch()}
      />
    );
  }
  if (isPending) return <Skeleton className="h-6 w-40" />;
  if (teams.length === 0) return <span>None</span>;

  return (
    <ul aria-label="Your teams" className="flex flex-wrap gap-2">
      {teams.map((team) => {
        const manages = teamAccess.holds(team.id, "update");
        const hint = manages
          ? `${team.description ? `${team.description} ` : ""}${MANAGES_HINT}`
          : (team.description ?? "");
        return (
          <li key={team.id}>
            <Tooltip content={hint || null}>
              <Chip
                tone="muted"
                tabIndex={hint ? 0 : undefined}
                icon={
                  manages ? (
                    <ShieldCheck aria-label="You manage this team" />
                  ) : undefined
                }
              >
                {team.name}
              </Chip>
            </Tooltip>
          </li>
        );
      })}
    </ul>
  );
}
