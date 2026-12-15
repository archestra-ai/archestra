import { renderHook } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import {
  useHasPermissions,
  useScopedCapabilities,
  useSession,
} from "@/lib/auth/auth.query";
import { teamEditGrants } from "@/lib/teams/team-access.test-data";
import { useTeams } from "@/lib/teams/team.query";
import { useTeamLimitAccess } from "./limits-access";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/teams/team.query");
beforeEach(() => {
  vi.mocked(useSession).mockReturnValue({
    data: { user: { id: "lead" } },
  } as ReturnType<typeof useSession>);
  vi.mocked(useHasPermissions).mockReturnValue({
    data: false,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useScopedCapabilities).mockReturnValue(teamEditGrants("a"));
  vi.mocked(useTeams).mockReturnValue({
    data: [
      {
        id: "a",
        name: "Parent",
        descendantTeams: [{ id: "child", name: "Child" }],
      },
      { id: "b" },
    ],
    isPending: false,
  } as ReturnType<typeof useTeams>);
});
it("opens Limits for a lead and grants writes to descendants while keeping the own ceiling read-only", () => {
  const { result } = renderHook(useTeamLimitAccess);
  expect(result.current.canRead).toBe(true);
  expect(result.current.globalRead).toBe(false);
  expect(result.current.teams.map((team) => team.id)).toEqual(["a", "child"]);
  for (const action of ["create", "update", "delete"] as const) {
    expect(
      result.current.allows(action, {
        entityType: "team",
        entityId: "child",
        teamManaged: false,
      }),
    ).toBe(true);
    expect(
      result.current.allows(action, { entityType: "team", entityId: "a" }),
    ).toBe(false);
    expect(
      result.current.allows(action, { entityType: "team", entityId: "b" }),
    ).toBe(false);
    expect(
      result.current.allows(action, {
        entityType: "organization",
        entityId: "a",
      }),
    ).toBe(false);
  }
});
it("preserves each organization action independently", () => {
  vi.mocked(useHasPermissions).mockImplementation(
    (permissions) =>
      ({
        data: permissions.llmLimit?.includes("read") ?? false,
        isPending: false,
      }) as ReturnType<typeof useHasPermissions>,
  );
  const { result } = renderHook(useTeamLimitAccess);
  expect(result.current.globalRead).toBe(true);
  expect(result.current.globalCreate).toBe(false);
  expect(
    result.current.allows("delete", { entityType: "team", entityId: "b" }),
  ).toBe(false);
});
it("keeps a directly administered child writable through its parent while protecting each top-level ceiling", () => {
  vi.mocked(useScopedCapabilities).mockReturnValue(
    teamEditGrants("parent", "child", "other"),
  );
  vi.mocked(useTeams).mockReturnValue({
    data: [
      {
        id: "parent",
        descendantTeams: [{ id: "child", name: "Child" }],
      },
      { id: "child", descendantTeams: [] },
      { id: "other", descendantTeams: [] },
    ],
    isPending: false,
  } as ReturnType<typeof useTeams>);
  const { result, rerender } = renderHook(useTeamLimitAccess);
  expect(result.current.managedTeams.map((team) => team.id)).toEqual(["child"]);
  for (const action of ["create", "update", "delete"] as const) {
    expect(
      result.current.allows(action, { entityType: "team", entityId: "child" }),
    ).toBe(true);
    for (const entityId of ["parent", "other"]) {
      expect(
        result.current.allows(action, { entityType: "team", entityId }),
      ).toBe(false);
      expect(result.current.isLocked({ entityType: "team", entityId })).toBe(
        true,
      );
    }
  }
  expect(
    result.current.isLocked({ entityType: "team", entityId: "child" }),
  ).toBe(false);
  vi.mocked(useTeams).mockReturnValue({
    data: [{ id: "child", name: "Child", descendantTeams: [] }],
    isPending: false,
  } as unknown as ReturnType<typeof useTeams>);
  rerender();
  expect(result.current.managedTeams).toEqual([]);
  expect(
    result.current.isLocked({ entityType: "team", entityId: "child" }),
  ).toBe(true);
});
it("does not open Limits for ordinary members", () => {
  vi.mocked(useScopedCapabilities).mockReturnValue(teamEditGrants());
  vi.mocked(useTeams).mockReturnValue({
    data: [{ id: "a" }],
    isPending: false,
  } as ReturnType<typeof useTeams>);
  expect(renderHook(useTeamLimitAccess).result.current.canRead).toBe(false);
});
it("opens Limits for someone with edit access to a team they are not in", () => {
  vi.mocked(useScopedCapabilities).mockReturnValue(teamEditGrants("a"));
  // The readable list holds the team; the caller's own (?mine) list does not.
  vi.mocked(useTeams).mockImplementation(
    (params) =>
      ({
        data: params?.mine
          ? []
          : [
              {
                id: "a",
                name: "Parent",
                descendantTeams: [{ id: "child", name: "Child" }],
              },
            ],
        isPending: false,
      }) as unknown as ReturnType<typeof useTeams>,
  );
  const { result } = renderHook(useTeamLimitAccess);
  expect(result.current.canRead).toBe(true);
  expect(result.current.teams.map((team) => team.id)).toEqual(["a", "child"]);
  expect(
    result.current.allows("create", { entityType: "team", entityId: "child" }),
  ).toBe(true);
});
