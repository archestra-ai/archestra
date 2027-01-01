import { isPermissionActionGranted, type Permissions } from "@archestra/shared";
import { isMcpInstallationAdmin } from "@/auth/mcp-catalog-permissions";
import { RequestLookups } from "@/auth/request-lookups";
import type { RegistryListOptions } from "@/models/internal-mcp-catalog";
import { isPredefinedAdmin } from "@/services/agent-tool-assignment";

/** What a person may see in the MCP registry, in the list model's terms. */
export async function registryViewerOptions(caller: {
  userId: string;
  organizationId: string;
}): Promise<{
  lookups: RequestLookups;
  permissions: Permissions;
  options: RegistryListOptions;
}> {
  // Every check below, and the model and decoration reads after it, resolve
  // the same caller: memoize membership, teams, roles and grants for this
  // request instead of reading them once per check.
  const lookups = new RequestLookups();
  const [isAdmin, predefinedAdmin, permissions] = await Promise.all([
    isMcpInstallationAdmin({ ...caller, lookups }),
    isPredefinedAdmin({ ...caller, lookups }),
    lookups.permissions(caller),
  ]);
  const canReadRegistry = isPermissionActionGranted({
    resource: "mcpRegistry",
    grantedActions: permissions.mcpRegistry ?? [],
    requiredAction: "read",
  });
  // GET /api/mcp_server's permission: without it the caller sees no installs,
  // so nothing derived from them either.
  const canReadInstalls = isPermissionActionGranted({
    resource: "mcpServerInstallation",
    grantedActions: permissions.mcpServerInstallation ?? [],
    requiredAction: "read",
  });
  return {
    lookups,
    permissions,
    options: {
      ...caller,
      lookups,
      expandSecrets: false,
      isAdmin,
      readGrantContext: canReadRegistry ? undefined : caller,
      installViewer: {
        userId: caller.userId,
        isMcpServerAdmin: isAdmin,
        isPredefinedAdmin: predefinedAdmin,
        canReadInstalls,
      },
    },
  };
}
