"use client";

import {
  alternativePagePermissionsMap,
  requiredPagePermissionsMap,
} from "@archestra/shared/access-control";
import type React from "react";
import { ForbiddenPage } from "@/app/_parts/forbidden-page";
import {
  isSettingsAreaPath,
  settingsAreaFallbackUrl,
} from "@/app/_parts/settings-navigation";
import { useSettingsAreaAccess } from "@/app/_parts/use-settings-area-access";
import { ClientRedirect } from "@/components/client-redirect";
import {
  useHasAnyPagePermissions,
  useHasPagePermissions,
} from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useTeamLimitAccess } from "@/lib/limits-access";
import { usePathname } from "@/lib/navigation";
import { sidebarPathname } from "@/lib/next-pages";
import { useServerRulesAccess } from "@/lib/openappa-github-sync.query";
import { POLICY_WORKSPACE_PATH } from "@/lib/openappa-policy-views";

export const WithPagePermissions: React.FC<React.PropsWithChildren> = ({
  children,
}) => {
  const pathname = guardedPathname(usePathname());
  const limitsAccess = useTeamLimitAccess();

  // Get required permissions for current page
  const requiredPermissions = resolvePagePermissions(pathname);
  const required = useHasPagePermissions(requiredPermissions || {});
  // A page that shows several kinds of record also opens with the permission
  // of any other kind (`alternativePagePermissionsMap`).
  const alternativePermissions = alternativePagePermissionsMap[pathname];
  const alternative = useHasAnyPagePermissions(alternativePermissions ?? []);
  const hasRequiredPermissions =
    required.data || (!!alternativePermissions && alternative.data);
  const isPending =
    !hasRequiredPermissions &&
    (required.isPending || (!!alternativePermissions && alternative.isPending));
  const canSeeSettings = useSettingsAreaAccess();
  // The Policy page also opens to a reader of some MCP server's rules.
  const serverRules = useServerRulesAccess();
  const isPolicy =
    pathname === POLICY_PATH || pathname === POLICY_WORKSPACE_PATH;
  const agentRuntime = useFeature("agentRuntime");
  const isModelProviders = pathname === MODEL_PROVIDERS_PATH;

  // No loader while the permission check is in flight. It used to render one
  // here, inside the shell and centred on the content column — a different
  // spot from the boot loader that had just been on screen, so the two read as
  // the indicator jumping across the page. The sidebar toggle carries the
  // progress; the content area simply stays empty until we know whether this
  // page is even allowed.
  //
  // Chat is the exception: it is what nearly every visitor opens first, and
  // almost everyone may use it, so it renders while the check runs and gives
  // way to the Forbidden page only if the answer is "no chat:read".
  if (
    (isPending ||
      (pathname === "/llm/limits" && limitsAccess.isPending) ||
      (pathname === "/usage" &&
        !hasRequiredPermissions &&
        limitsAccess.isTeamAdminPending) ||
      (isPolicy && !hasRequiredPermissions && serverRules.scoped === null) ||
      (isModelProviders &&
        !hasRequiredPermissions &&
        agentRuntime === undefined)) &&
    requiredPermissions
  ) {
    return isOptimisticChatPath(pathname) ? <>{children}</> : null;
  }

  // A reader without the Settings area (the member baseline) is sent to the
  // personal page that holds what they came for, before any Settings page —
  // or a Forbidden page — renders.
  if (isSettingsAreaPath(pathname)) {
    if (canSeeSettings === null) return null;
    if (!canSeeSettings) {
      const fallback = settingsAreaFallbackUrl(pathname);
      // Credentials links carry state in the query (filters, GitHub connect
      // results); Personal Settings → Credentials reads the same parameters.
      return (
        <ClientRedirect
          to={fallback}
          keepQuery={fallback === "/account/credentials"}
        />
      );
    }
  }

  // Show forbidden page if user doesn't have required permissions
  if (
    requiredPermissions &&
    !hasRequiredPermissions &&
    !(pathname === "/llm/limits" && limitsAccess.canRead) &&
    // A team admin sees the Costs page scoped to their teams.
    !(pathname === "/usage" && limitsAccess.isTeamAdmin) &&
    !(isPolicy && serverRules.scoped) &&
    // Personal Claude Code subscription management lives on Model Providers
    // and is self-service when Agent Runtime is enabled; provider-key lists
    // and organization plans remain gated inside the page.
    !(isModelProviders && agentRuntime === true)
  ) {
    return <ForbiddenPage />;
  }

  return <>{children}</>;
};

/**
 * The path whose permissions guard the page. A redesigned settings page
 * under `/next/settings`, or one in `GUARDED_AS_OLD_PAGE`, is guarded as its
 * old page, so the same readers
 * reach it, and readers without the Settings area are sent away the same.
 */
function guardedPathname(pathname: string) {
  const old = sidebarPathname(pathname);
  return isSettingsAreaPath(old) ||
    GUARDED_AS_OLD_PAGE.some(
      (path) => old === path || old.startsWith(`${path}/`),
    )
    ? old
    : pathname;
}

/**
 * Redesigned pages outside Settings that open to the same readers as their
 * old page, each with the pages under it.
 */
const GUARDED_AS_OLD_PAGE = ["/usage", "/openappa", "/nocturne", "/registries"];

/** New chat and a conversation; not the other pages under /chat. */
function isOptimisticChatPath(pathname: string) {
  if (pathname === "/chat") return true;
  const segment = /^\/chat\/([^/]+)$/.exec(pathname)?.[1];
  return !!segment && !NON_CONVERSATION_CHAT_SEGMENTS.has(segment);
}

const NON_CONVERSATION_CHAT_SEGMENTS = new Set(["new", "runs"]);

const MODEL_PROVIDERS_PATH = "/llm/model-providers";
const POLICY_PATH = "/openappa/policy";

function resolvePagePermissions(pathname: string) {
  const exact = requiredPagePermissionsMap[pathname];
  if (exact) return exact;
  const pathSegments = pathname.split("/").filter(Boolean);
  for (const [pattern, permissions] of Object.entries(
    requiredPagePermissionsMap,
  )) {
    const patternSegments = pattern.split("/").filter(Boolean);
    if (patternSegments.length !== pathSegments.length) continue;
    const matches = patternSegments.every(
      (segment, index) =>
        (/^\[[^/]+\]$/.test(segment) && !!pathSegments[index]) ||
        segment === pathSegments[index],
    );
    if (matches) return permissions;
  }
  return undefined;
}
