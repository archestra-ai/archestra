import { getFixedRole } from "@archestra/shared/fixed-roles";
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useRoles } from "@/lib/role.query";
import { useRoleNames } from "./use-role-names";

vi.mock("@/lib/role.query", () => ({ useRoles: vi.fn() }));

const FIXED_ROLE = "fixed:agents:reader";

describe("useRoleNames", () => {
  it("names a custom role as its author typed it, and built-in roles by their curated names", () => {
    vi.mocked(useRoles).mockReturnValue({
      data: [
        { role: "member", name: "member", predefined: true },
        { role: "ios_devs", name: "iOS devs", predefined: false },
      ],
    } as unknown as ReturnType<typeof useRoles>);

    const { result } = renderHook(() => useRoleNames());

    expect(
      result.current(`member, ios_devs,${FIXED_ROLE},removed_role`),
    ).toEqual([
      "Member",
      // Not "Ios Devs", rebuilt from the identifier.
      "iOS devs",
      getFixedRole(FIXED_ROLE)?.name,
      // A role that is gone, or not readable, still reads as words.
      "removed role",
    ]);
  });

  it("reads identifiers as words until the roles have loaded", () => {
    vi.mocked(useRoles).mockReturnValue({
      data: undefined,
    } as unknown as ReturnType<typeof useRoles>);

    const { result } = renderHook(() => useRoleNames({ enabled: false }));

    expect(result.current("admin,ios_devs")).toEqual(["Admin", "ios devs"]);
    expect(useRoles).toHaveBeenLastCalledWith({ enabled: false });
  });
});
