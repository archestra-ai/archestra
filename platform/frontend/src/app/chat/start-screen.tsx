import type { ReactNode } from "react";
import { ChatPageBar } from "@/components/chat/chat-page-bar";

/**
 * A screen in a chat's place (connect a provider, no agents yet, a chat that
 * is gone) under the same bar as a new chat.
 */
export function StartScreen({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      <ChatPageBar title={title} />
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">{children}</div>
    </div>
  );
}
