"use client";

import {
  DEFAULT_RESOURCE_ACCESS_RELATIONS,
  RESOURCE_ACCESS_RELATIONS,
  type ResourceAccessRelation,
} from "@archestra/shared";
import { type ReactNode, useEffect } from "react";
import { ChatPageBar } from "@/components/chat/chat-page-bar";
import { ResourceListActions } from "@/components/kit/access/resource-list-actions";
import { Button } from "@/components/kit/button";
import { PageBar } from "@/components/kit/page-header";
import Link from "@/components/link";
import { RESOURCE_ACCESS_FILTER_PARAMS } from "@/components/resource-access-filter";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";

/**
 * Projects and apps are listed twice, and the address says which. Chat's tab
 * has the reader's own: what they made, what they or their team were added to,
 * and what they pinned. All settings has everything they can read. A link that
 * asks the tab for what only the whole list has (an access filter, deleted
 * ones) goes on to it.
 */
export function useChatList(list: ChatList) {
  const { all, resource } = CHAT_LISTS[list];
  const router = useRouter();
  const searchParams = useSearchParams();
  const showsAll = usePathname() === all.href;
  const redirectTo =
    !showsAll && ALL_ONLY_PARAMS.some((param) => searchParams.has(param))
      ? `${all.href}?${searchParams.toString()}`
      : null;
  useEffect(() => {
    if (redirectTo) router.replace(redirectTo);
  }, [redirectTo, router]);
  // Who reads every one sees them all from the start.
  const { data: readsAll } = useHasPermissions({ [resource]: ["read"] }, "*");
  return {
    showsAll,
    /** The access filter's start, in All settings. */
    defaultAccess: readsAll
      ? RESOURCE_ACCESS_RELATIONS
      : DEFAULT_RESOURCE_ACCESS_RELATIONS,
  };
}

/** What is the reader's without a pin. */
export const YOURS: ResourceAccessRelation[] = ["mine", "shared"];

/** The bar of the projects or apps page: chat's tab, or a page of its own. */
export function ChatListBar({
  list,
  showsAll,
  primaryAction,
}: {
  list: ChatList;
  showsAll: boolean;
  primaryAction?: ReactNode;
}) {
  const { all, resource } = CHAT_LISTS[list];
  return showsAll ? (
    <PageBar
      title={all.title}
      actions={<ResourceListActions resource={resource} />}
      primaryAction={primaryAction}
    />
  ) : (
    <ChatPageBar
      current={list}
      actions={
        <Button variant="ghost" asChild>
          <Link href={all.href}>
            <span>{all.title}</span>
          </Link>
        </Button>
      }
      primaryAction={primaryAction}
    />
  );
}

// === Internal helpers

type ChatList = "projects" | "apps";

const CHAT_LISTS = {
  projects: {
    resource: "project",
    all: { title: "All projects", href: "/next/registries/projects" },
  },
  apps: {
    resource: "app",
    all: { title: "All apps", href: "/next/registries/apps" },
  },
} as const;

const ALL_ONLY_PARAMS = [...RESOURCE_ACCESS_FILTER_PARAMS, "status"];
