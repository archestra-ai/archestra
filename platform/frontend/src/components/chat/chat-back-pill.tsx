"use client";

import { BackPill } from "@/components/kit/page-header";
import { chatOrigin } from "@/lib/chat/chat-launch";
import { useSearchParams } from "@/lib/navigation";

/** Back to the page this chat was started from, if it was started from one. */
export function ChatBackPill() {
  const origin = chatOrigin(useSearchParams());
  // A long chat name gives way, not the way back.
  return origin ? (
    <div className="shrink-0">
      <BackPill {...origin} />
    </div>
  ) : null;
}
