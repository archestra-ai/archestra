"use client";

import { useCallback, useMemo } from "react";
import type { LimitData } from "@/app/llm/(costs)/limits/_parts/limit-rules.utils";
import { useAgentOptionsByIds } from "@/lib/agent-options.query";
import { useEnvironments } from "@/lib/environment.query";
import { useTeamLimitAccess } from "@/lib/limits-access";
import { useMemberOptionsReferences } from "@/lib/member-options.query";
import { useOauthClients } from "@/lib/oauth-clients.query";
import { useTeams } from "@/lib/teams/team.query";
import { useAllVirtualApiKeys } from "@/lib/virtual-api-keys.query";

/**
 * Names for what each limit applies to (a team, a user, a key, …), loaded
 * for the limits on the page. A name that no longer resolves reads
 * "Unknown team" and so on, rather than an id.
 */
export function useLimitEntities(limits: LimitData[]) {
  const access = useTeamLimitAccess();
  const { data: allTeams = EMPTY } = useTeams({
    includeRelations: false,
    enabled: access.globalCreate || access.globalRead,
  });
  // Limits permission does not imply organization-wide team access. Keep
  // administered descendants even when the team list only has memberships.
  const teams = useMemo(
    () => [
      ...new Map(
        [
          ...access.teams,
          ...(access.globalCreate || access.globalRead ? allTeams : []),
        ].map((team) => [team.id, team]),
      ).values(),
    ],
    [access.teams, access.globalCreate, access.globalRead, allTeams],
  );
  const { data: members = EMPTY } = useMemberOptionsReferences({
    ids: idsOf(limits, "user"),
  });
  const { data: virtualKeysData } = useAllVirtualApiKeys({
    everyPage: true,
    enabled: access.globalRead,
  });
  const virtualKeys = virtualKeysData?.data ?? EMPTY;
  const { data: oauthClientsData } = useOauthClients({
    everyPage: true,
    capability: "llm:proxy",
    enabled: access.globalRead,
  });
  const oauthClients = oauthClientsData?.data ?? EMPTY;
  const { data: agents = EMPTY } = useAgentOptionsByIds({
    ids: idsOf(limits, "agent"),
    filters: { agentType: "agent" },
  });
  const { data: environmentsData, isLoading: environmentsLoading } =
    useEnvironments(access.globalRead);
  const environments = environmentsData?.environments ?? EMPTY;

  const nameOf = useCallback(
    (limit: Pick<LimitData, "entityType" | "entityId">) => {
      const find = <T extends { id: string }>(list: T[]) =>
        list.find((candidate) => candidate.id === limit.entityId);
      switch (limit.entityType) {
        case "organization":
          return "Organization";
        case "team":
          return find(teams)?.name ?? "Unknown team";
        case "user": {
          const member = find(members);
          return member?.name ?? member?.email ?? "Unknown user";
        }
        case "virtual_key":
          return find(virtualKeys)?.name ?? "Unknown key";
        case "llm_oauth_client":
          return find(oauthClients)?.name ?? "Unknown OAuth client";
        case "agent":
          return find(agents)?.name ?? "Unknown agent";
        case "environment":
          return find(environments)?.name ?? "Unknown environment";
        default:
          return "Unknown";
      }
    },
    [teams, members, virtualKeys, oauthClients, agents, environments],
  );

  return { nameOf, environments, environmentsLoading };
}

// ===

// Stable empty lists: a disabled query must not hand each render a new array.
const EMPTY: never[] = [];

function idsOf(limits: LimitData[], entityType: LimitData["entityType"]) {
  return limits
    .filter((limit) => limit.entityType === entityType)
    .map((limit) => limit.entityId);
}
