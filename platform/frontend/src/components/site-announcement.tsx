"use client";

import {
  Info,
  type LucideIcon,
  OctagonAlert,
  TriangleAlert,
  X,
} from "lucide-react";
import { Suspense, useId, useLayoutEffect, useRef, useState } from "react";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { preloadableLazy } from "@/lib/utils/preloadable-lazy";
import { cn } from "@/lib/utils/tailwind";

export type SiteAnnouncementTone = "info" | "warning" | "critical";

export interface SiteAnnouncementLink {
  text: string;
  url: string;
}

/** A link inside the announcement: underlined, in the text's own colour. */
export const ANNOUNCEMENT_LINK_CLASS =
  "rounded-sm underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current";

/**
 * The admin's announcement as an inset callout: a tinted box with the tone's
 * icon, at most two lines of text with "Show more" past that, an optional
 * link after the text, and a close button unless the tone is Critical.
 *
 * Info and Warning are announced politely (`status`), Critical as an
 * `alert`. Nothing slides or fades: it appears and leaves in one frame.
 *
 * `preview` draws it exactly the same for the settings page, but silent
 * (no live region) and with a close button that does nothing.
 */
export function SiteAnnouncement({
  content,
  tone,
  link,
  dismissible = true,
  collapsible = true,
  onDismiss,
  preview = false,
}: {
  content: string;
  tone: SiteAnnouncementTone;
  link?: SiteAnnouncementLink | null;
  /** Ignored for Critical, which can never be dismissed. */
  dismissible?: boolean;
  /** `false` always shows the whole text, with no "Show more". */
  collapsible?: boolean;
  onDismiss?: () => void;
  preview?: boolean;
}) {
  const textId = useId();
  const text = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const Icon = TONE_ICON[tone];
  const canDismiss = dismissible && tone !== "critical";

  // "Show more" only when two lines don't hold the text. Measured while
  // clamped; once expanded the toggle stays to fold it back.
  useLayoutEffect(() => {
    const element = text.current;
    if (!element || expanded || !collapsible) return;
    const measure = () =>
      setOverflowing(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [expanded, collapsible]);

  return (
    <div
      role={preview ? undefined : tone === "critical" ? "alert" : "status"}
      data-slot="site-announcement"
      data-tone={tone}
      className={cn(
        "flex min-h-9 items-start gap-2 rounded-lg border px-3 py-2 text-sm leading-5 font-normal",
        TONE_CLASS[tone],
      )}
    >
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div
        ref={text}
        id={textId}
        data-slot="site-announcement-text"
        // A link clipped past the second line opens the text when it gets
        // keyboard focus, instead of scrolling the clipped box.
        onFocus={() => {
          if (overflowing && !expanded) setExpanded(true);
        }}
        className={cn(
          "min-w-0 flex-1 wrap-anywhere",
          collapsible && !expanded && "line-clamp-2",
        )}
      >
        {/* Plain text shows at once while the markdown renderer loads, so
            the box never appears empty and fills in. */}
        <Suspense fallback={<span>{toPlainText(content)}</span>}>
          <announcementMarkdown.Component content={content} />
        </Suspense>
        {link && (
          <span>
            {" "}
            <a
              href={link.url}
              target="_blank"
              rel="noopener noreferrer"
              className={ANNOUNCEMENT_LINK_CLASS}
            >
              {link.text}
            </a>
          </span>
        )}
      </div>
      {collapsible && (overflowing || expanded) && (
        <UnstyledButton
          aria-expanded={expanded}
          aria-controls={textId}
          onClick={() => setExpanded(!expanded)}
          className={cn("shrink-0 whitespace-nowrap", ANNOUNCEMENT_LINK_CLASS)}
        >
          <span>{expanded ? "Show less" : "Show more"}</span>
        </UnstyledButton>
      )}
      {canDismiss && (
        <UnstyledButton
          aria-label="Dismiss announcement"
          onClick={preview ? undefined : onDismiss}
          // A 24px target in a 20px line: the negative margin keeps the box
          // at its 36px minimum.
          className="-my-0.5 -mr-1 flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-current/10 focus-visible:outline-2 focus-visible:outline-current"
        >
          <X aria-hidden className="size-4" />
        </UnstyledButton>
      )}
    </div>
  );
}

// ===

const TONE_CLASS: Record<SiteAnnouncementTone, string> = {
  info: "border-banner-info-border bg-banner-info-bg text-banner-info-text",
  warning:
    "border-banner-warning-border bg-banner-warning-bg text-banner-warning-text",
  critical:
    "border-banner-critical-border bg-banner-critical-bg text-banner-critical-text",
};

const TONE_ICON: Record<SiteAnnouncementTone, LucideIcon> = {
  info: Info,
  warning: TriangleAlert,
  critical: OctagonAlert,
};

// Most pages have no announcement; its markdown renderer loads only when one
// shows.
const announcementMarkdown = preloadableLazy<{ content: string }>(() =>
  import("./site-announcement-markdown").then((m) => ({
    default: m.SiteAnnouncementMarkdown,
  })),
);

/**
 * The markdown as plain text: link labels without their targets and no
 * emphasis, heading or code marks. Shown only until the renderer loads.
 */
function toPlainText(markdown: string): string {
  return markdown
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/(\*\*|__|\*|_|`)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
