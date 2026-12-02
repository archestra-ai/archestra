import {
  ARCHESTRA_TOOL_SHORT_NAMES,
  type ArchestraToolShortName,
} from "@archestra/shared";
import {
  requiredEndpointPermissionsMap,
  roleActionResourceFor,
} from "@archestra/shared/access-control";
import { describe, expect, test } from "vitest";
import {
  AUDIT_NOT_YET_REVIEWED,
  CHECKS_ROUTE_PERMISSION_PER_CALL,
  NOT_YET_MAPPED,
  TOOL_ONLY,
  TOOL_ROUTE_TWINS,
  UNAUDITED_MUTATING_TOOLS,
} from "@/test/tool-route-twins";
import { isToolAudited } from "./audit";
import { isToolGrantGated, TOOL_PERMISSIONS } from "./rbac";

const MUTATING_NAME =
  /^(create|update|edit|patch|delete|set|add|remove|assign|unassign|bulk_assign|bulk_remove|enable|disable|restore|publish|transfer|deploy|resolve|bind|connect|sync|propose|link|unlink|scaffold|refine|write|save|copy|cancel|steer|start|post|run|reload|upload)_/;

describe("tools and their REST routes", () => {
  test("every tool names its routes, or why it has none", () => {
    const unsorted: string[] = [];
    const twice: string[] = [];
    for (const tool of ARCHESTRA_TOOL_SHORT_NAMES) {
      const lists = [
        tool in TOOL_ROUTE_TWINS,
        tool in TOOL_ONLY,
        NOT_YET_MAPPED.has(tool),
      ].filter(Boolean).length;
      if (lists === 0) unsorted.push(tool);
      if (lists > 1) twice.push(tool);
    }
    expect(unsorted, "add to TOOL_ROUTE_TWINS or TOOL_ONLY").toEqual([]);
    expect(twice, "listed more than once").toEqual([]);
  });

  test("a tool's permission agrees with each route it mirrors", () => {
    const disagreements: string[] = [];
    for (const [tool, routes] of Object.entries(TOOL_ROUTE_TWINS)) {
      const shortName = tool as ArchestraToolShortName;
      if (CHECKS_ROUTE_PERMISSION_PER_CALL.has(shortName)) continue;
      const permission = TOOL_PERMISSIONS[shortName];
      for (const routeId of routes) {
        const route = requiredEndpointPermissionsMap[routeId];
        if (route === undefined) {
          disagreements.push(
            `${tool}: route ${routeId} has no permission entry`,
          );
          continue;
        }
        const routeIsOpen = Object.keys(route).length === 0;
        if (routeIsOpen) {
          // The handler decides, from grants on the object. The tool may keep
          // a coarse gate only if a grant on one object also opens it.
          if (permission !== null && !isToolGrantGated(shortName))
            disagreements.push(
              `${tool}: route ${routeId} is open to every caller and checks in its handler, but the tool requires ${permission.resource}:${permission.action} with no grant path`,
            );
          continue;
        }
        const actions =
          permission === null
            ? undefined
            : (route as Record<string, readonly string[] | undefined>)[
                roleActionResourceFor(permission.resource)
              ];
        if (permission === null || !actions?.includes(permission.action))
          disagreements.push(
            `${tool}: route ${routeId} requires ${JSON.stringify(route)}, the tool ${permission ? `${permission.resource}:${permission.action}` : "nothing"}`,
          );
      }
    }
    expect(disagreements).toEqual([]);
  });

  test("every mutating tool writes an audit row, or says why not", () => {
    const silent = ARCHESTRA_TOOL_SHORT_NAMES.filter(
      (tool) =>
        MUTATING_NAME.test(tool) &&
        !isToolAudited(tool) &&
        !(tool in UNAUDITED_MUTATING_TOOLS) &&
        !AUDIT_NOT_YET_REVIEWED.has(tool),
    );
    expect(
      silent,
      "add a TOOL_AUDIT_SPECS entry or an UNAUDITED_MUTATING_TOOLS reason",
    ).toEqual([]);
  });

  test("an unaudited-tool reason is dropped once the tool is audited", () => {
    const stale = [
      ...Object.keys(UNAUDITED_MUTATING_TOOLS),
      ...AUDIT_NOT_YET_REVIEWED,
    ].filter((tool) => isToolAudited(tool));
    expect(stale).toEqual([]);
  });
});
