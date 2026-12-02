"use client";

import { FieldDescription } from "@/components/ui/field-description";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useAssignableTeams, useTeam } from "@/lib/teams/team.query";

/**
 * The team a service account belongs to. It can use what is shared with the
 * team, including its MCP connections, and gets the roles the team passes down. Org team managers can pick any team; anyone else
 * only the teams they belong to (the API still requires team admin).
 */
export function ServiceAccountTeamSelect({
  id,
  value,
  onChange,
}: {
  id: string;
  value: string | null;
  onChange: (teamId: string | null) => void;
}) {
  const { data: canManageTeams } = useHasPermissions({ team: ["update"] });
  const { data: teams = [] } = useAssignableTeams({
    isResourceAdmin: !!canManageTeams,
  });
  // A linked team outside the caller's own list still needs its name shown.
  const isListed = !value || teams.some((team) => team.id === value);
  const { data: linkedTeam } = useTeam(isListed ? undefined : value);
  const options =
    !isListed && linkedTeam
      ? [{ id: linkedTeam.id, name: linkedTeam.name }, ...teams]
      : teams;

  return (
    <div className="space-y-2">
      <Label htmlFor={id}>Team</Label>
      <FieldDescription id={`${id}-description`}>
        Optional. The account can use anything shared with this team, including
        the team&apos;s MCP connections, and gets the roles the team passes
        down.
      </FieldDescription>
      <Select
        value={value ?? NO_TEAM}
        onValueChange={(next) => onChange(next === NO_TEAM ? null : next)}
      >
        <SelectTrigger
          id={id}
          aria-describedby={`${id}-description`}
          className="w-full"
        >
          <SelectValue placeholder="No team" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NO_TEAM}>No team</SelectItem>
          {options.map((team) => (
            <SelectItem key={team.id} value={team.id}>
              {team.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

// === Internal helpers

const NO_TEAM = "__none__";
