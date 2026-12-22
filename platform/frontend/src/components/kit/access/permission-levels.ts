// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

import type { ResourcePermissionAction } from "@archestra/shared";
import {
  Eye,
  KeyRound,
  type LucideIcon,
  Pencil,
  Play,
  Server,
} from "lucide-react";

/** One level a recipient can be given, as every level picker lists it. */
export type PermissionLevelOption = {
  value: string;
  label: string;
  description: string;
  actions: readonly ResourcePermissionAction[];
  disabled?: boolean;
};

/** The icon a level carries wherever levels are listed. */
export function permissionLevelIcon(
  option: Pick<PermissionLevelOption, "actions">,
): LucideIcon {
  const has = (action: ResourcePermissionAction) =>
    option.actions.includes(action);
  if (has("configure-deployment-spec")) return Server;
  if (has("manage-permissions")) return KeyRound;
  if (has("update") || has("configure")) return Pencil;
  if (has("use") || option.actions.some(isDeployAction)) return Play;
  return Eye;
}

/**
 * The preset a picked recipient starts at: "use" when the viewer may grant
 * it, otherwise the broadest level they may grant short of handing over
 * permission management, which a new recipient never gets by default. A
 * shared chat session, which has no "use", starts at view, not at manage.
 */
export function defaultAddedPreset<
  T extends { value: string; actions: readonly string[]; disabled: boolean },
>(presets: T[]): T | undefined {
  const allowed = presets.filter((preset) => !preset.disabled);
  return (
    allowed.find((preset) => preset.value === "use") ??
    allowed
      .filter((preset) => !preset.actions.includes("manage-permissions"))
      .at(-1) ??
    allowed[0]
  );
}

// ===

function isDeployAction(action: ResourcePermissionAction): boolean {
  return action.startsWith("deploy-");
}
