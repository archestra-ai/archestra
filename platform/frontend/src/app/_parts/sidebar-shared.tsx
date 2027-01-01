// This file contains Enterprise regions licensed under LICENSE_ENTERPRISE.
"use client";

import {
  COMMUNITY_DOCS_URL,
  COMMUNITY_SLACK_URL,
  E2eTestId,
  GITHUB_REPO_NEW_ISSUE_URL,
  GITHUB_REPO_URL,
} from "@archestra/shared";
import { BookOpen, Bug, Github, Search, Slack, Star } from "lucide-react";
import type React from "react";
import { ShortcutHint } from "@/app/_parts/shortcut-hint";
import { SidebarUserMenu } from "@/app/_parts/sidebar-user-menu";
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { SHORTCUT_SEARCH } from "@/consts";
import { useIsAuthenticated } from "@/lib/auth/use-is-authenticated";
import config from "@/lib/config/config";
import { useDocsScreenshotMode } from "@/lib/docs-screenshot-mode";
import { useGithubStars } from "@/lib/github/github.query";
import { cn } from "@/lib/utils/tailwind";

/** Parts the sidebar and the old design's sidebar (`old-sidebar.tsx`) share. */

/**
 * Opens chat search (Cmd/Ctrl+K does too), at the right end of the history's
 * first label. Hovering swaps the magnifier for the shortcut, so the click
 * that would open search teaches the key.
 */
export function SearchChatsAction() {
  const { isMobile, setOpenMobile } = useSidebar();
  return (
    <UnstyledButton
      type="button"
      aria-label="Search chats"
      className="group/search absolute top-1/2 right-1 flex h-6 min-w-6 -translate-y-1/2 items-center justify-center rounded-md px-1 text-muted-foreground outline-hidden hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring"
      onClick={() => {
        if (isMobile) setOpenMobile(false);
        openConversationSearch();
      }}
    >
      <Search
        aria-hidden
        className="size-4 group-hover/search:hidden group-focus-visible/search:hidden"
      />
      <ShortcutHint
        modifier="mod"
        letter={SHORTCUT_SEARCH.label}
        className="ml-0 hidden text-xs group-hover/search:inline group-focus-visible/search:inline"
      />
    </UnstyledButton>
  );
}

/**
 * Community links are optional chrome; gate them so white-labeled shells do not
 * render the links or trigger their noncritical GitHub metadata queries.
 */
export function SidebarCommunityLinks({ className }: { className?: string }) {
  const isAuthenticated = useIsAuthenticated();
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // Show community menu items unless the Enterprise license env var is set
  // (the small-team free tier doesn't hide them).
  const showLicenseCommunityLinks = !config.enterpriseFeatures.core;
  // SPDX-SnippetEnd
  const docsScreenshotMode = useDocsScreenshotMode();
  const showCommunityLinks = showLicenseCommunityLinks && !docsScreenshotMode;
  // GitHub stars are cosmetic and external, so defer them until after the
  // authenticated shell data has had a chance to load.
  const { data: starCount } = useGithubStars({
    enabled: showCommunityLinks && isAuthenticated,
    deferMs: 5000,
  });
  if (!showCommunityLinks) return null;
  return (
    <SidebarGroup className={className}>
      <SidebarGroupContent>
        <SidebarMenu>
          <CommunityLink
            href={GITHUB_REPO_URL}
            tooltip="Star us on GitHub"
            icon={<Github />}
          >
            <span className="flex items-center gap-2">
              Star us on GitHub
              <span className="flex items-center gap-1 text-xs">
                <Star className="h-3 w-3" />
                {starCount}
              </span>
            </span>
          </CommunityLink>
          <CommunityLink
            href={COMMUNITY_DOCS_URL}
            tooltip="Documentation"
            icon={<BookOpen />}
          >
            <span>Documentation</span>
          </CommunityLink>
          <CommunityLink
            href={COMMUNITY_SLACK_URL}
            tooltip="Talk to developers"
            icon={<Slack />}
          >
            <span>Talk to developers</span>
          </CommunityLink>
          <CommunityLink
            href={GITHUB_REPO_NEW_ISSUE_URL}
            tooltip="Report a bug"
            icon={<Bug />}
          >
            <span>Report a bug</span>
          </CommunityLink>
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  );
}

/** The signed-in person at the sidebar's foot; an avatar on the icon rail. */
export function SidebarUserRow() {
  return (
    <SidebarGroup className="mt-auto p-0">
      <SidebarGroupContent>
        <div
          data-testid={E2eTestId.SidebarUserProfile}
          className={cn(
            "overflow-hidden",
            // Collapsed: hide text/chevron, show only avatar circle
            "group-data-[collapsible=icon]:flex group-data-[collapsible=icon]:justify-center",
            "group-data-[collapsible=icon]:[&_button]:size-7 group-data-[collapsible=icon]:[&_button]:min-w-0 group-data-[collapsible=icon]:[&_button]:rounded-full group-data-[collapsible=icon]:[&_button]:p-0",
            "group-data-[collapsible=icon]:[&_[data-slot=avatar]]:size-7",
            "group-data-[collapsible=icon]:[&_[data-slot=avatar-fallback]]:text-[9px]",
            "group-data-[collapsible=icon]:[&_button>div]:gap-0",
            "group-data-[collapsible=icon]:[&_button>div>div:not([data-slot=avatar])]:hidden",
            "group-data-[collapsible=icon]:[&_button>svg]:hidden",
          )}
        >
          <SidebarUserMenu />
        </div>
      </SidebarGroupContent>
    </SidebarGroup>
  );
}

export function openConversationSearch() {
  window.dispatchEvent(new CustomEvent("open-conversation-search"));
}

// === Internal helpers

function CommunityLink({
  href,
  tooltip,
  icon,
  children,
}: {
  href: string;
  tooltip: string;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton asChild tooltip={tooltip}>
        <a href={href} target="_blank" rel="noopener noreferrer">
          {icon}
          {children}
        </a>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
