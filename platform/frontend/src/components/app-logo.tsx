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
  size = "default",
}: {
  size?: LogoSize;
} = {}) {
  const appName = useAppName();
  const { logo, logoDark, isLoadingAppearance } = useOrgTheme() ?? {};
  const { resolvedTheme } = useTheme();
  const effectiveLogo = resolvedTheme === "dark" && logoDark ? logoDark : logo;

  if (isLoadingAppearance) {
    return <div className={LOADING_HEIGHT[size]} aria-hidden="true" />;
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

  return <DefaultAppLogo size={size} />;
}

/**
 * The product's own wordmark, with no white-label logo: also the local app's,
 * which has no organization to ask for one.
 */
export function DefaultAppLogo({
  size = "default",
}: {
  size?: LogoSize;
} = {}) {
  return (
    <div
      className={cn(
        "flex flex-col gap-1",
        size !== "wordmark" && "items-center",
      )}
    >
      {/* The wordmark is drawn in near-black, so invert it for dark mode. */}
      <Image
        src={DEFAULT_APP_WORDMARK}
        alt={APP_DISPLAY_NAME}
        width={138}
        height={24}
        className={cn("w-auto shrink-0 dark:invert", WORDMARK_CLASS[size])}
      />
      {size !== "wordmark" && (
        <p className="text-xs leading-4 text-muted-foreground">
          Secure AI Platform
        </p>
      )}
    </div>
  );
}

// === Internal helpers

/**
 * "compact" is the old design's sidebar: a 16px wordmark over the tagline.
 * "wordmark" is the sidebar's: 20px on the left edge, without the tagline.
 */
type LogoSize = "default" | "compact" | "wordmark";

const WORDMARK_CLASS: Record<LogoSize, string> = {
  default: "h-6",
  compact: "h-4",
  wordmark: "h-5 self-start",
};

const LOADING_HEIGHT: Record<LogoSize, string> = {
  default: "h-[47px]",
  compact: "h-9",
  wordmark: "h-5",
};
