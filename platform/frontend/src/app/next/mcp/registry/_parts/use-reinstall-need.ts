import { useCanModifyCatalogItem } from "@/app/mcp/registry/_parts/catalog-edit-access";
import type {
  RegistryListItem as CatalogItem,
  InstalledServer,
} from "@/app/mcp/registry/_parts/mcp-server-card";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { canReinstallInstall } from "@/lib/mcp/mcp-server-issues";

/**
 * Whether a server in the list waits for the reader to reinstall it, and what
 * exactly: their flagged installs, or the one pod everybody shares, which only
 * the server's editors restart.
 */
export function useReinstallNeed({
  item,
  servers,
}: {
  item: CatalogItem;
  /** Every install of this catalog item the page loaded. */
  servers: InstalledServer[];
}) {
  const { data: session } = useSession();
  const userId = session?.user?.id;
  const { data: canManageInstalls } = useHasPermissions(
    { mcpRegistry: ["update"] },
    "*",
  );
  const { canModify } = useCanModifyCatalogItem(
    item.serverType === "builtin" ? null : item,
  );
  const viewer = {
    userId: userId ?? null,
    canManageInstalls: !!canManageInstalls,
  };
  const flaggedInstalls = servers.filter(
    (server) =>
      server.reinstallRequired && canReinstallInstall({ server, viewer }),
  );
  const sharedPodOutdated =
    item.serverType === "local" &&
    item.multitenant === true &&
    item.catalogReinstallRequired === true;
  const sharedPod = sharedPodOutdated && canModify;
  // A colleague's own install is theirs to worry about.
  const servesReader = flaggedInstalls.some(
    (server) => server.canUseCredential !== false,
  );
  return {
    needed:
      item.serverType !== "desktop_mcp" &&
      (sharedPod || (servesReader && !sharedPodOutdated)),
    flaggedInstalls,
    sharedPod,
  };
}
