"use client";

import { useEffect } from "react";
import { useInteractionSessions } from "@/lib/interactions/interaction.query";
import { llmSessionHref } from "@/lib/interactions/llm-log-links";
import { useRouter } from "@/lib/navigation";

/** A session as the lookup lists it: keyed by its ID, or by its lone request. */
type ListedSession = { sessionId: string | null; interactionId: string | null };

/**
 * Where a link that names a run goes. An A2A caller holds a task ID and a
 * context ID, and neither is the key an Agent Runtime run's requests are
 * logged under. One matching session is that session's page, with the link's
 * own query kept; several are the session list, searched by the same ID. Null
 * when the ID names no other session.
 */
export function runSessionHref(params: {
  id: string;
  sessions: ListedSession[];
  query: string;
}): string | null {
  const keys = params.sessions
    .map((session) => session.sessionId ?? session.interactionId)
    .filter((key): key is string => !!key && key !== params.id);
  if (keys.length === 0) return null;
  if (keys.length > 1) {
    return `/llm/logs?search=${encodeURIComponent(params.id)}`;
  }
  const href = llmSessionHref(keys[0]);
  return params.query ? `${href}?${params.query}` : href;
}

/**
 * Sends a page opened with a run ID or an A2A context ID to the session that
 * holds it. Read only once the ID is known not to be a session's own.
 */
export function useRunSessionRedirect(params: {
  id: string;
  /** Whether the ID named no session. */
  unknownSession: boolean;
  /** The link's query string, without the leading `?`. */
  query: string;
}): { pending: boolean } {
  const router = useRouter();
  const lookup = useInteractionSessions({
    sessionOrRunId: params.id,
    limit: 2,
    toastOnError: false,
    enabled: params.unknownSession,
  });
  const href =
    params.unknownSession && lookup.data && !lookup.isPlaceholderData
      ? runSessionHref({
          id: params.id,
          sessions: lookup.data.data,
          query: params.query,
        })
      : null;
  useEffect(() => {
    if (href) router.replace(href);
  }, [href, router]);
  return {
    pending:
      params.unknownSession &&
      (href !== null || lookup.isPending || lookup.isPlaceholderData),
  };
}
