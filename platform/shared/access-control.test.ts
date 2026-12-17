import { describe, expect, test } from "vitest";
import {
  adminPermissions,
  allAvailableActions,
  buildForbiddenErrorMessage,
  editorPermissions,
  findUngrantablePermissions,
  memberPermissions,
  permissionDescriptions,
  platformAdminPermissions,
  predefinedPermissionsMap,
  requiredEndpointPermissionsMap,
  requiredPagePermissionsMap,
  withDerivedPermissions,
} from "./access-control";
import { getFixedRole } from "./fixed-roles";
import {
  type Action,
  internalResources,
  type Resource,
} from "./permission.types";
import { ADMIN_ROLE_NAME } from "./roles";
import { RouteId } from "./routes";

describe("access-control", () => {
  test("every route and page gate names an action its resource has", () => {
    // A gate on an action no role can hold locks everyone out, silently.
    const unreachable: string[] = [];
    for (const [gate, permissions] of [
      ...Object.entries(requiredEndpointPermissionsMap),
      ...Object.entries(requiredPagePermissionsMap),
    ]) {
      for (const [resource, actions] of Object.entries(permissions ?? {})) {
        for (const action of actions ?? []) {
          if (!allAvailableActions[resource as Resource]?.includes(action)) {
            unreachable.push(`${gate}: ${resource}:${action}`);
          }
        }
      }
    }
    expect(unreachable).toEqual([]);
  });

  test("every resource:action combination has a permissionDescription", () => {
    const missing: string[] = [];

    for (const resource of Object.keys(allAvailableActions) as Resource[]) {
      if (internalResources.includes(resource)) continue;

      for (const action of allAvailableActions[resource]) {
        const key = `${resource}:${action}`;
        if (!permissionDescriptions[key]) {
          missing.push(key);
        }
      }
    }

    expect(missing).toEqual([]);
  });

  test("permissionDescriptions has no stale entries", () => {
    const validKeys = new Set<string>();

    for (const resource of Object.keys(allAvailableActions) as Resource[]) {
      for (const action of allAvailableActions[resource]) {
        validKeys.add(`${resource}:${action}`);
      }
    }

    const stale = Object.keys(permissionDescriptions).filter(
      (key) => !validKeys.has(key),
    );

    expect(stale).toEqual([]);
  });

  describe("auditLog resource", () => {
    test("admin role has auditLog:read", () => {
      expect(predefinedPermissionsMap[ADMIN_ROLE_NAME].auditLog).toContain(
        "read",
      );
    });

    test("editor role does not have auditLog:read", () => {
      expect(editorPermissions.auditLog).not.toContain("read");
    });

    test("member role does not have auditLog:read", () => {
      expect(memberPermissions.auditLog).not.toContain("read");
    });

    test("permissionDescriptions has auditLog:read entry", () => {
      expect(permissionDescriptions["auditLog:read"]).toBeDefined();
      expect(permissionDescriptions["auditLog:read"].length).toBeGreaterThan(0);
    });

    test("auditLog exposes own and organization-wide visibility", () => {
      expect(allAvailableActions.auditLog).toEqual(["read", "admin"]);
    });
  });

  test("restoring installs uses delete while catalog restore authorizes the resolved object", () => {
    expect(requiredEndpointPermissionsMap[RouteId.RestoreMcpServer]).toEqual({
      mcpServerInstallation: ["delete"],
    });
    expect(
      requiredEndpointPermissionsMap[RouteId.RestoreInternalMcpCatalogItem],
    ).toEqual({});
  });

  describe("complete-onboarding route", () => {
    // Completing onboarding flips the org-wide onboardingComplete flag, so it
    // must require admin-level organizationSettings:update, not merely
    // authentication — otherwise any member could flip it.
    test("CompleteOnboarding requires organizationSettings:update", () => {
      const required =
        requiredEndpointPermissionsMap[RouteId.CompleteOnboarding];
      expect(required?.organizationSettings).toContain("update");
    });

    test("the member role cannot complete onboarding", () => {
      expect(memberPermissions.organizationSettings).not.toContain("update");
    });

    test("GetOrganization stays authenticated-only", () => {
      expect(requiredEndpointPermissionsMap[RouteId.GetOrganization]).toEqual(
        {},
      );
    });

    // The map is Partial<>: deleting this entry compiles fine and turns every
    // RUM ingest into a 403 the fire-and-forget client swallows silently.
    test("IngestRumEvents stays authenticated-only", () => {
      expect(requiredEndpointPermissionsMap[RouteId.IngestRumEvents]).toEqual(
        {},
      );
    });
  });

  describe("outbound A2A administration", () => {
    test("external A2A pages share the Agents read gate", () => {
      for (const page of [
        "/agents/a2a",
        "/agents/a2a/new",
        "/agents/a2a/[id]",
      ]) {
        expect(requiredPagePermissionsMap[page]).toEqual({
          agent: ["read"],
        });
      }
      expect(requiredPagePermissionsMap["/a2a/agents"]).toBeUndefined();
    });

    test("the Agent chooser takes the permission its create calls need", () => {
      expect(requiredPagePermissionsMap["/agents/new"]).toEqual({
        agent: ["create"],
      });
    });

    test("the roles pages take the ac action their API calls need", () => {
      expect(requiredPagePermissionsMap["/settings/roles/new"]).toEqual({
        ac: ["create"],
      });
      expect(requiredPagePermissionsMap["/settings/roles/[id]"]).toEqual({
        ac: ["read"],
      });
      expect(requiredPagePermissionsMap["/settings/roles/[id]/edit"]).toEqual({
        ac: ["update"],
      });
    });

    test("connecting an external agent takes the same permission as creating a local one", () => {
      for (const routeId of [
        RouteId.InspectA2aRemoteAgent,
        RouteId.CreateA2aRemoteAgent,
      ]) {
        expect(requiredEndpointPermissionsMap[routeId]).toEqual({
          agent: ["create"],
        });
      }
    });

    test("each external agent's own grants decide everything after it exists", () => {
      // The route gate only admits agent readers. The handler then checks the
      // external agent's permission policy for the action it performs.
      for (const routeId of [
        RouteId.ListA2aRemoteAgents,
        RouteId.GetA2aRemoteAgent,
        RouteId.UpdateA2aRemoteAgent,
        RouteId.DeleteA2aRemoteAgent,
        RouteId.ListA2aRemoteAgentRuns,
        RouteId.TransferRemoteAgentOwnership,
      ]) {
        expect(requiredEndpointPermissionsMap[routeId]).toEqual({
          agent: ["read"],
        });
      }
    });

    test("organization settings play no part in external agents", () => {
      for (const routeId of [
        RouteId.InspectA2aRemoteAgent,
        RouteId.CreateA2aRemoteAgent,
        RouteId.ListA2aRemoteAgents,
        RouteId.GetA2aRemoteAgent,
        RouteId.UpdateA2aRemoteAgent,
        RouteId.DeleteA2aRemoteAgent,
        RouteId.ListA2aRemoteAgentRuns,
        RouteId.TransferRemoteAgentOwnership,
      ]) {
        expect(requiredEndpointPermissionsMap[routeId]).not.toHaveProperty(
          "organizationSettings",
        );
      }
    });
  });

  describe("organization settings", () => {
    test("only admin roles can see or change organization settings", () => {
      expect(adminPermissions.organizationSettings).toEqual(["read", "update"]);
      expect(platformAdminPermissions.organizationSettings).toEqual([
        "read",
        "update",
      ]);
      expect(editorPermissions.organizationSettings).toEqual([]);
      expect(memberPermissions.organizationSettings).toEqual([]);
    });

    test("every signed-in user sees the site notification banner, admins manage it", () => {
      expect(
        requiredEndpointPermissionsMap[RouteId.GetSiteNotification],
      ).toEqual({});
      for (const routeId of [
        RouteId.CreateSiteNotification,
        RouteId.UpdateSiteNotification,
        RouteId.DeleteSiteNotification,
      ]) {
        expect(requiredEndpointPermissionsMap[routeId]).toEqual({
          organizationSettings: ["update"],
        });
      }
    });
  });

  describe("invitations follow member:create", () => {
    test("a role that can add members can invite and cancel invitations", () => {
      expect(
        withDerivedPermissions({ member: ["read", "create"] }).invitation,
      ).toEqual(["create", "cancel"]);
    });

    test("a stored invitation grant without member:create is dropped", () => {
      expect(
        withDerivedPermissions({
          member: ["read"],
          invitation: ["create", "cancel"],
        }),
      ).toEqual({ member: ["read"] });
    });

    test("invitations are hidden from the role editor", () => {
      expect(internalResources).toContain("invitation");
    });
  });

  describe("log metadata follows log:read", () => {
    test("a role that reads logs keeps the session list without an edit", () => {
      expect(withDerivedPermissions({ log: ["read"] }).log).toEqual([
        "read",
        "read-metadata",
      ]);
    });

    test("metadata alone opens the session list and no log content", () => {
      expect(
        requiredEndpointPermissionsMap[RouteId.GetLlmProxyLogSessions],
      ).toEqual({ log: ["read-metadata"] });
      expect(withDerivedPermissions({ log: ["read-metadata"] })).toEqual({
        log: ["read-metadata"],
      });
    });
  });

  describe("sandbox artifact route", () => {
    // the download_file tool (agent:read) hands out this artifact URL, so
    // the fetch route must require the same permission — otherwise a role that
    // produced an artifact gets a 403 on a URL it just earned.
    test("getSkillSandboxArtifact requires agent:read", () => {
      const required =
        requiredEndpointPermissionsMap[RouteId.GetSkillSandboxArtifact];
      expect(required).toEqual({ agent: ["read"] });
    });
  });

  describe("project file routes", () => {
    // Project files follow project access; there is no separate files gate.
    test.each([RouteId.GetProjectFiles, RouteId.UploadProjectFiles])(
      "%s requires only project:read",
      (routeId) => {
        expect(requiredEndpointPermissionsMap[routeId]).toEqual({
          project: ["read"],
        });
      },
    );
  });

  describe("secrets routes", () => {
    test("the secrets backend is organization settings", () => {
      expect(requiredEndpointPermissionsMap[RouteId.GetSecretsType]).toEqual({
        organizationSettings: ["read"],
      });
      expect(
        requiredEndpointPermissionsMap[RouteId.CheckSecretsConnectivity],
      ).toEqual({ organizationSettings: ["update"] });
      expect(requiredPagePermissionsMap["/settings/secrets"]).toEqual({
        organizationSettings: ["read"],
      });
    });
  });

  describe("conversation soft-delete routes", () => {
    // Restore is the inverse of delete, and listing the trash is part of the
    // delete/restore lifecycle — both gate on chat:delete so a chat:read-only
    // role can see active chats but neither the trash nor the restore action.
    test("RestoreChatConversation requires chat:delete", () => {
      expect(
        requiredEndpointPermissionsMap[RouteId.RestoreChatConversation]?.chat,
      ).toEqual(["delete"]);
    });

    test("GetDeletedChatConversations requires chat:delete", () => {
      expect(
        requiredEndpointPermissionsMap[RouteId.GetDeletedChatConversations]
          ?.chat,
      ).toEqual(["delete"]);
    });

    test("the member role can restore and view trashed chats (members can delete)", () => {
      expect(memberPermissions.chat).toContain("delete");
    });

    // Pin the intended divergence from the active-list sibling: a live 403 for a
    // chat:read-only caller isn't reachable in the chat route tests (that harness
    // injects request.user and skips the RBAC middleware), so enforcement is
    // proven generically in the middleware tests. Here we lock the map contract
    // that makes it bite — the trash/restore routes must gate on delete, NOT
    // read, so they never collapse to the same gate as GetChatConversations.
    test("GetChatConversations (the active list) still gates on chat:read", () => {
      expect(
        requiredEndpointPermissionsMap[RouteId.GetChatConversations]?.chat,
      ).toEqual(["read"]);
    });

    test("trash/restore routes do NOT gate on chat:read (divergence from the active list)", () => {
      expect(
        requiredEndpointPermissionsMap[RouteId.GetDeletedChatConversations]
          ?.chat,
      ).not.toContain("read");
      expect(
        requiredEndpointPermissionsMap[RouteId.RestoreChatConversation]?.chat,
      ).not.toContain("read");
    });
  });

  describe("MCP server re-authentication route", () => {
    // Returns true when `rolePermissions` covers every resource:action pair the
    // route's RBAC middleware gate demands. Mirrors what hasPermission() does
    // for the requiredEndpointPermissionsMap entry before the handler runs.
    const roleSatisfiesRoute = (
      rolePermissions: Partial<Record<Resource, Action[]>>,
      routeId: RouteId,
    ): boolean => {
      const required = requiredEndpointPermissionsMap[routeId] ?? {};
      return Object.entries(required).every(([resource, actions]) =>
        (actions as Action[]).every((action) =>
          rolePermissions[resource as Resource]?.includes(action),
        ),
      );
    };

    // Re-authentication re-supplies credentials for a connection the caller can
    // already install — it must not demand a stricter permission than install.
    // The handler's own gate (mcp-server.ts) only requires mcpServerInstallation
    // :create and then does scope-aware authorization; if the middleware gate
    // asks for :update instead, members who installed a connection hit a bare
    // 403 the moment their OAuth token expires and they try to re-authenticate.
    test("requires the same install permission as InstallMcpServer", () => {
      expect(
        requiredEndpointPermissionsMap[RouteId.ReauthenticateMcpServer],
      ).toEqual(requiredEndpointPermissionsMap[RouteId.InstallMcpServer]);
    });

    test("is satisfiable by the member role (members can install)", () => {
      // Members can install (and therefore own) connections...
      expect(memberPermissions.mcpServerInstallation).toContain("create");
      // ...so the middleware gate must let them reach the re-auth handler.
      expect(
        roleSatisfiesRoute(memberPermissions, RouteId.ReauthenticateMcpServer),
      ).toBe(true);
    });
  });
});

describe("buildForbiddenErrorMessage", () => {
  test("names the blocked action and the missing permission with its description", () => {
    expect(
      buildForbiddenErrorMessage({
        routeId: RouteId.UploadProjectFiles,
        missingPermissions: { project: ["read"] },
      }),
    ).toBe(
      "You don't have permission to upload project files. Missing permission: project:read (View projects, their schedules, and your own sessions inside them).",
    );
  });

  test("keeps acronyms readable when humanizing the route id", () => {
    expect(buildForbiddenErrorMessage({ routeId: "getMcpServerLogs" })).toBe(
      "You don't have permission to get MCP server logs.",
    );
  });

  test("lists multiple missing permissions in stable order", () => {
    const message = buildForbiddenErrorMessage({
      missingPermissions: { project: ["read"], agent: ["read"] },
    });
    expect(message).toContain("Missing permissions:");
    expect(message).toContain(
      "agent:read (Open Agents, and use the code sandboxes and files of agents you can use)",
    );
    expect(message).toContain(
      "project:read (View projects, their schedules, and your own sessions inside them)",
    );
    expect(message.indexOf("agent:read")).toBeLessThan(
      message.indexOf("project:read"),
    );
  });

  test("degrades to a generic sentence without route or permissions", () => {
    expect(buildForbiddenErrorMessage({})).toBe(
      "You don't have permission to perform this action.",
    );
  });
});

describe("own-vs-all log split (Read and Admin role actions)", () => {
  // Read covers own rows; Admin expands organization-wide visibility.
  // Read Metadata is the session list of own rows without content.
  test("Read and Admin are the role actions on both resources, plus log metadata", () => {
    expect(allAvailableActions.log).toEqual(["read", "read-metadata", "admin"]);
    expect(allAvailableActions.auditLog).toEqual(["read", "admin"]);
    expect(permissionDescriptions["log:admin"]).toBeDefined();
    expect(permissionDescriptions["auditLog:admin"]).toBeDefined();
  });

  test("editor sees only own logs; member has neither log resource", () => {
    expect(editorPermissions.log).toEqual(["read", "read-metadata"]);
    expect(editorPermissions.auditLog).toEqual([]);
    expect(memberPermissions.log).toEqual([]);
    expect(memberPermissions.auditLog).toEqual([]);
  });

  test("Guardrails records have their own resource, apart from log", () => {
    for (const resource of ["guardrailsLog"] as const) {
      expect(allAvailableActions[resource]).toEqual(["read", "admin"]);
      expect(editorPermissions[resource]).toEqual(["read"]);
      expect(memberPermissions[resource]).toEqual([]);
    }
    expect(permissionDescriptions["log:admin"]).not.toMatch(/yell|consult/i);
  });
});

describe("platform_admin predefined role", () => {
  test("withholds impersonation, sign-in setup and organization-wide diagnostics", () => {
    const p = predefinedPermissionsMap.platform_admin;
    expect(p.log).toEqual(["read", "read-metadata"]);
    expect(p.auditLog).toEqual(["read"]);
    expect(p.guardrailsLog).toEqual(["read"]);
    expect(p.member).not.toContain("impersonate");
    expect(p.identityProvider).toEqual(["read", "delete"]);
    // …and is otherwise the full admin set.
    const narrowed = [
      "log",
      "auditLog",
      "guardrailsLog",
      "member",
      "identityProvider",
    ];
    for (const [resource, actions] of Object.entries(allAvailableActions)) {
      if (narrowed.includes(resource)) continue;
      expect(p[resource as keyof typeof p]).toEqual(actions);
    }
  });

  test("cannot grant the withheld permissions (no-escalation rule)", () => {
    const p = predefinedPermissionsMap.platform_admin;
    expect(findUngrantablePermissions(p, adminPermissions)).toEqual(
      expect.arrayContaining([
        "member:impersonate",
        "log:admin",
        "auditLog:admin",
        "guardrailsLog:admin",
        "identityProvider:create",
        "identityProvider:update",
      ]),
    );
    expect(
      findUngrantablePermissions(
        p,
        getFixedRole("fixed:identity-providers:writer")?.permission ?? {},
      ),
    ).toEqual(["identityProvider:create", "identityProvider:update"]);
    // …while granting its own role or member stays possible.
    expect(findUngrantablePermissions(p, p)).toEqual([]);
    expect(findUngrantablePermissions(p, memberPermissions)).toEqual([]);
  });
});
