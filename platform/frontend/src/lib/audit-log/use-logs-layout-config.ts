import {
  alternativePagePermissionsMap,
  requiredPagePermissionsMap,
} from "@archestra/shared/access-control";
import { LOGS_LAYOUT_CONFIG } from "@/consts";
import { usePermissionMap } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";

export function useLogsLayoutConfig() {
  const permissionMap = usePermissionMap(
    requiredPagePermissionsMap,
    alternativePagePermissionsMap,
  );
  const openappaEnabled = useFeature("openappaEnabled");

  return {
    ...LOGS_LAYOUT_CONFIG,
    tabs: [
      { label: "LLM Proxy", href: "/llm/logs" },
      { label: "MCP Gateway", href: "/mcp/logs" },
      ...(openappaEnabled && permissionMap?.["/consults/logs"]
        ? [{ label: "Guardrails", href: "/consults/logs" }]
        : []),
      ...(permissionMap?.["/connections/logs"]
        ? [{ label: "Client connections", href: "/connections/logs" }]
        : []),
      ...(permissionMap?.["/audit/logs"]
        ? [{ label: "Audit", href: "/audit/logs" }]
        : []),
    ],
  };
}
