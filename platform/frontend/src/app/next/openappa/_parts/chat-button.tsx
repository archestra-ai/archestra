"use client";

import { BUILT_IN_AGENT_NAMES, type Permissions } from "@archestra/shared";
import type { ReactNode } from "react";
import {
  type OpenAppaChatSubject,
  useOpenAppaChatLaunch,
} from "@/app/openappa/_parts/openappa-chat-button";
import { Button, type ButtonProps } from "@/components/kit/button";
import { Tooltip } from "@/components/kit/tooltip";
import Link from "@/components/link";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { formatMissingPermissions } from "@/lib/auth/auth.utils";
import { CHAT_LAUNCH_PARAM } from "@/lib/chat/launched-chat";

/**
 * Opens a chat with the configuration agent on `subject`: a link once the
 * agent is known and the reader may use it. A refused one stays in place,
 * says why on hover, and does nothing; while the agent failed to load, a
 * click asks for it again.
 */
export function ChatButton({
  subject,
  permissions,
  launch: launchName,
  children,
  ...props
}: Omit<ButtonProps, "asChild" | "onClick" | "children"> & {
  subject: OpenAppaChatSubject;
  permissions?: Permissions;
  /** Has the browser remember the chat under this name (`launchedChatId`). */
  launch?: string;
  children: ReactNode;
}) {
  const launch = useChatLaunch(subject, permissions);
  if (launch.href) {
    const href = launchName
      ? `${launch.href}&${CHAT_LAUNCH_PARAM}=${launchName}`
      : launch.href;
    return (
      <Button {...props} asChild>
        <Link href={href}>{children}</Link>
      </Button>
    );
  }
  return (
    <Tooltip content={launch.reason}>
      <Button
        type="button"
        {...props}
        aria-disabled={!launch.retry || undefined}
        onClick={launch.retry}
      >
        {children}
      </Button>
    </Tooltip>
  );
}

/**
 * Where a chat on `subject` opens, or why it can't: a missing permission,
 * the agent unavailable, or the agent failed to load (`retry` asks again).
 */
export function useChatLaunch(
  subject: OpenAppaChatSubject,
  permissions?: Permissions,
): { href: string | null; reason?: string; retry?: () => void } {
  const launch = useOpenAppaChatLaunch({ subject, permissions });
  const allowed = useHasPermissions(launch.permissions);
  if (allowed.data === false)
    return {
      href: null,
      reason: formatMissingPermissions(
        allowed.missingPermissions ?? launch.permissions,
      ),
    };
  if (launch.href && allowed.data) return { href: launch.href };
  if (launch.agents.isError)
    return {
      href: null,
      reason: "Could not load the chat agent. Click to retry.",
      retry: () => void launch.agents.refetch(),
    };
  return {
    href: null,
    reason: launch.agents.isPending
      ? undefined
      : `${BUILT_IN_AGENT_NAMES.OPENAPPA_CONFIG} is unavailable`,
  };
}
