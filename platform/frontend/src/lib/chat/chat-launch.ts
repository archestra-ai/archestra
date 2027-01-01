import { CHAT_LAUNCH_PARAM } from "./launched-chat";
import { NEW_CHAT_HREF } from "./new-chat";

/**
 * A new chat with `draft` in the composer, for the reader to finish and send.
 * `from` is the page they are on, filters included: the chat links back to it.
 * Without `agentId` the chat starts on the reader's usual agent.
 */
export function draftChatHref({
  draft,
  from,
  agentId,
}: {
  draft: string;
  from: string;
  agentId?: string | null;
}): string {
  return `/chat?${new URLSearchParams({
    ...(agentId ? { agentId } : {}),
    [CHAT_DRAFT_PARAM]: draft,
    [CHAT_FROM_PARAM]: from,
  })}`;
}

/** `href` of a chat, linking back to the page `from` if it starts chats. */
export function chatHrefFrom(href: string, from: string): string {
  const origin = new URLSearchParams({ [CHAT_FROM_PARAM]: from });
  if (!chatOrigin(origin)) return href;
  return `${href}${href.includes("?") ? "&" : "?"}${origin}`;
}

/** What a link that starts a chat with a prompt asks for. */
export type ChatLaunch = {
  href: string;
  text: string;
  agentId: string | null;
  /** The button's name, to remember the chat by (`rememberLaunchedChat`). */
  name: string | null;
  /** The page the chat links back to. */
  from: string;
};

/** Null for any other link, a new chat without a prompt included. */
export function parseChatLaunch(href: string): ChatLaunch | null {
  const url = new URL(href, window.location.origin);
  if (url.origin !== window.location.origin || url.pathname !== NEW_CHAT_HREF)
    return null;
  const params = url.searchParams;
  const text = params.get(CHAT_DRAFT_PARAM) ?? params.get("user_prompt");
  if (!text) return null;
  return {
    href,
    text,
    agentId: params.get("agentId"),
    name: params.get(CHAT_LAUNCH_PARAM),
    from: params.get(CHAT_FROM_PARAM) ?? "",
  };
}

/** An existing chat with `draft` in its composer, linking back to `from`. */
export function chatHrefWithDraft({
  href,
  draft,
  from,
}: {
  href: string;
  draft: string;
  from: string;
}): string {
  const params = new URLSearchParams({ [CHAT_DRAFT_PARAM]: draft });
  return chatHrefFrom(`${href}?${params}`, from);
}

export const CHAT_DRAFT_PARAM = "draft";

/**
 * The page a chat was started from, for its back link. Only pages that start
 * chats count: the address bar can hold anything.
 */
export function chatOrigin(
  searchParams: Pick<URLSearchParams, "get">,
): { label: string; href: string } | undefined {
  const href = searchParams.get(CHAT_FROM_PARAM);
  const label = href && originLabel(href.split("?")[0]);
  return label ? { label, href } : undefined;
}

/** `href` of a chat, still linking back to where the current one does. */
export function withChatOrigin(
  href: string,
  searchParams: Pick<URLSearchParams, "get">,
): string {
  return chatHrefFrom(href, searchParams.get(CHAT_FROM_PARAM) ?? "");
}

// === Internal helpers

const CHAT_FROM_PARAM = "from";

function originLabel(pathname: string): string | undefined {
  // Every Guardrails page has buttons that start a chat.
  if (/^\/next\/openappa(\/|$)/.test(pathname)) return "Guardrails";
  return ORIGIN_LABELS[pathname];
}

const ORIGIN_LABELS: Record<string, string> = {
  "/next/agents": "Agents",
  "/next/skills": "Skills",
};
