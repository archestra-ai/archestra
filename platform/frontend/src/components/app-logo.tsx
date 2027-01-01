// This file contains Enterprise regions licensed under LICENSE_ENTERPRISE.
"use client";

import { useTheme } from "next-themes";
import Image from "@/components/image";
import config from "@/lib/config/config";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useOrgTheme } from "@/lib/use-org-theme";
import { cn } from "@/lib/utils/tailwind";

// white-label-ok: default brand mark, shown only when no white-label logo is configured
const APP_DISPLAY_NAME = "Archestra.AI";
const DEFAULT_APP_WORDMARK = "/logo.svg";

export function AppLogo({
  compact = false,
}: {
  /** The sidebar's: a 20px wordmark on the left edge, without the tagline. */
  compact?: boolean;
} = {}) {
  const appName = useAppName();
  const { logo, logoDark, isLoadingAppearance } = useOrgTheme() ?? {};
  const { resolvedTheme } = useTheme();
  const effectiveLogo = resolvedTheme === "dark" && logoDark ? logoDark : logo;

  if (isLoadingAppearance) {
    return <div className={compact ? "h-5" : "h-[47px]"} aria-hidden="true" />;
  }

  if (effectiveLogo) {
    return (
      // The logo slot has a width of its own (the 200px the settings page
      // asks for) and lays the image out as a block. An SVG that declares no
      // width and height, only a viewBox, has no size of its own: it takes
      // the width of its container, and in a container sized by its content
      // that width is zero, so the logo would not show at all.
      <div className="mx-auto w-[200px] max-w-full space-y-1 text-center">
        <img
          src={effectiveLogo}
          alt={`${appName} logo`}
          width={200}
          height={60}
          className="mx-auto block object-contain max-w-full max-h-12 w-auto h-auto"
        />
        {/* SPDX-SnippetBegin */}
        {/* SPDX-SnippetCopyrightText: 2026 Archestra Inc. */}
        {/* SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */}
        {!config.enterpriseFeatures.fullWhiteLabeling && (
          <p className="text-xs text-muted-foreground">
            Powered by {APP_DISPLAY_NAME}
          </p>
        )}
        {/* SPDX-SnippetEnd */}
      </div>
    );
  }

  return <DefaultAppLogo compact={compact} />;
}

/**
 * The product's own wordmark, with no white-label logo: also the local app's,
 * which has no organization to ask for one.
 */
export function DefaultAppLogo({
  compact = false,
}: {
  compact?: boolean;
} = {}) {
  return (
    <div className={cn("flex flex-col gap-1", !compact && "items-center")}>
      {/* The wordmark is drawn in near-black, so invert it for dark mode. */}
      <Image
        src={DEFAULT_APP_WORDMARK}
        alt={APP_DISPLAY_NAME}
        width={138}
        height={24}
        className={cn(
          "w-auto shrink-0 dark:invert",
          compact ? "h-5 self-start" : "h-6",
        )}
      />
      {!compact && (
        <p className="text-xs leading-4 text-muted-foreground">
          Secure AI Platform
        </p>
      )}
    </div>
  );
}
