import type { Permissions } from "@archestra/shared";
import {
  type DesktopMcpInstallState,
  desktopAddAction,
} from "@/app/mcp/registry/_parts/desktop-mcp-install";
import {
  installBlockedSummary,
  useMcpInstallBlockers,
} from "@/app/mcp/registry/_parts/mcp-credential-blockers";
import type { RegistryListItem } from "@/app/mcp/registry/_parts/mcp-server-card";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { formatMissingPermissions } from "@/lib/auth/auth.utils";
import { useFeature } from "@/lib/config/config.query";
import { useLocalMcpDisabledReason } from "@/lib/mcp/use-orchestrator";

/** Why the reader can't install this server now, if they can't. */
export function useInstallRefusal(
  item: RegistryListItem,
  desktopState: DesktopMcpInstallState | null,
): string | undefined {
  const blockers = useMcpInstallBlockers(item);
  const localMcpEnabled = useFeature("localMcpServers");
  const localMcpDisabledReason = useLocalMcpDisabledReason();
  const createRefusal = useMissing({ mcpServerInstallation: ["create"] });
  if (item.serverType === "desktop_mcp") {
    const add = desktopAddAction({
      state: desktopState,
      installedForViewer: item.install.installedForViewer,
    });
    return add?.disabledReason ?? createRefusal;
  }
  if (item.serverType === "local" && item.imageApprovalRequired)
    return "The Docker image needs admin approval first";
  if (item.serverType === "local" && !localMcpEnabled)
    return localMcpDisabledReason;
  if (blockers.length > 0) return installBlockedSummary(blockers);
  return createRefusal;
}

/** Why the reader lacks `permissions` (at `scope`), if they do. */
export function useMissing(
  permissions: Permissions,
  scope?: string,
): string | undefined {
  const { data: allowed, missingPermissions } = useHasPermissions(
    permissions,
    scope,
  );
  if (allowed !== false) return undefined;
  return formatMissingPermissions(missingPermissions ?? permissions);
}
