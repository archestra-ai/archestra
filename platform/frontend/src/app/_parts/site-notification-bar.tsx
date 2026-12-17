"use client";

import { X } from "lucide-react";
import { Suspense, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { usePublicConfig } from "@/lib/config/config.query";
import {
  dismissSiteNotification,
  isSiteNotificationDismissed,
  subscribeToSiteNotificationDismissals,
} from "@/lib/site-notification-dismissal";
import { preloadableLazy } from "@/lib/utils/preloadable-lazy";

// Most pages have no banner; its markdown renderer loads only when one shows.
const siteNotificationMarkdown = preloadableLazy<{ content: string }>(() =>
  import("./site-notification-markdown").then((m) => ({
    default: m.SiteNotificationMarkdown,
  })),
);

/**
 * Instance-wide banner driven by ARCHESTRA_SITE_NOTIFICATION_MESSAGE
 * (surfaced via public config). The dismissal id is derived from the content,
 * so a changed message reappears after a previous one was dismissed.
 */
export function EnvSiteNotificationBar() {
  const { data: publicConfig } = usePublicConfig();
  const message = publicConfig?.siteNotificationMessage;

  if (!message) {
    return null;
  }

  return (
    <SiteNotificationBar
      content={message}
      notificationId={`env-${contentHash(message)}`}
    />
  );
}

/**
 * Warns that the running build is a release candidate, which is unstable.
 * Dismissed per version, so the next release candidate shows it again.
 */
export function ReleaseCandidateNotificationBar({
  version,
}: {
  version?: string;
}) {
  if (!version || !RC_VERSION.test(version)) {
    return null;
  }

  return (
    <SiteNotificationBar
      content={`This is a release candidate (${version}). It's unstable: features may change or break between releases.`}
      notificationId={`release-candidate-${version}`}
    />
  );
}

interface SiteNotificationBarProps {
  content: string;
  notificationId: string;
  /**
   * When false the bar has no close button and shows even if this browser
   * dismissed it while it was still dismissible.
   */
  dismissible?: boolean;
}

export function SiteNotificationBar({
  content,
  notificationId,
  dismissible = true,
}: SiteNotificationBarProps) {
  // Hydration starts from the server's answer (not dismissed: it cannot read
  // storage) and switches to the stored one right after. Until then the head
  // script's stylesheet keeps a dismissed bar hidden.
  const dismissed = useSyncExternalStore(
    subscribeToSiteNotificationDismissals,
    () => isSiteNotificationDismissed(notificationId),
    () => false,
  );

  if (dismissible && dismissed) {
    return null;
  }

  const handleDismiss = () => dismissSiteNotification(notificationId);

  return (
    <div className="sticky top-0 z-40 border-b border-primary bg-primary text-primary-foreground shadow-sm">
      <div className="flex items-start gap-3 px-6 py-2">
        <div className="flex-1 text-sm [&_a]:font-medium [&_a]:underline [&_a]:underline-offset-2 [&_h1]:my-0 [&_h1]:text-sm [&_h1]:font-semibold [&_h1]:leading-5 [&_h2]:my-0 [&_h2]:text-sm [&_h2]:font-semibold [&_h2]:leading-5 [&_p]:my-0 [&_strong]:font-semibold">
          {/* The text shows at once, as plain text, while the markdown
              renderer loads, so the band never appears empty and fills in. */}
          <Suspense fallback={<p>{toPlainText(content)}</p>}>
            <siteNotificationMarkdown.Component content={content} />
          </Suspense>
        </div>
        {dismissible && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="shrink-0 text-primary-foreground hover:bg-primary-foreground hover:text-primary"
            onClick={handleDismiss}
            aria-label="Dismiss notification"
          >
            <X className="h-4 w-4" />
          </Button>
        )}
      </div>
    </div>
  );
}

// Release candidates are tagged X.Y.Z-rc.N (with or without a leading v).
const RC_VERSION = /^v?\d+\.\d+\.\d+-rc\.\d+$/;

function contentHash(content: string) {
  let hash = 5381;
  for (let i = 0; i < content.length; i++) {
    hash = ((hash << 5) + hash + content.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

/**
 * The banner's markdown as plain text: link labels without their targets and
 * no emphasis, heading or code marks. Shown only until the renderer loads.
 */
function toPlainText(markdown: string): string {
  return markdown
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/(\*\*|__|\*|_|`)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
