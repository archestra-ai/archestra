// This file contains Enterprise regions licensed under LICENSE_ENTERPRISE.
"use client";

import { useSyncExternalStore } from "react";
import {
  SiteAnnouncement,
  type SiteAnnouncementLink,
  type SiteAnnouncementTone,
} from "@/components/site-announcement";
import config from "@/lib/config/config";
import { usePublicConfig } from "@/lib/config/config.query";
import {
  dismissSiteNotification,
  isSiteNotificationDismissed,
  siteAnnouncementId,
  subscribeToSiteNotificationDismissals,
} from "@/lib/site-notification-dismissal";
import type { SiteNotification } from "@/lib/site-notification.query";

/**
 * Every announcement that applies, as a stack of callouts: the deployment's
 * ARCHESTRA_SITE_NOTIFICATION_MESSAGE, the admin's site notification, and the
 * release-candidate warning. Renders nothing when all are absent or
 * dismissed, so the slot it lands in takes no room.
 */
export function SiteAnnouncements({
  notification,
  version,
}: {
  notification?: SiteNotification | null;
  version?: string;
}) {
  const envMessage = useEnvAnnouncementMessage();
  const announcements: Announcement[] = [];
  if (envMessage) {
    announcements.push({
      content: envMessage,
      tone: "info",
      dismissible: true,
    });
  }
  if (notification) {
    announcements.push({
      content: notification.content,
      tone: notification.tone,
      link:
        notification.linkText && notification.linkUrl
          ? { text: notification.linkText, url: notification.linkUrl }
          : null,
      dismissible: notification.dismissible,
    });
  }
  const releaseCandidate = releaseCandidateAnnouncement(version);
  if (releaseCandidate) announcements.push(releaseCandidate);
  return <AnnouncementStack announcements={announcements} />;
}

/** Only the deployment's message: what the sign-in pages show. */
export function EnvSiteAnnouncement() {
  const envMessage = useEnvAnnouncementMessage();
  return (
    <AnnouncementStack
      announcements={
        envMessage
          ? [{ content: envMessage, tone: "info", dismissible: true }]
          : []
      }
    />
  );
}

// ===

interface Announcement {
  content: string;
  tone: SiteAnnouncementTone;
  link?: SiteAnnouncementLink | null;
  dismissible: boolean;
  /** How long a dismissal lasts; for good when absent. */
  dismissalMs?: number;
  collapsible?: boolean;
}

function AnnouncementStack({
  announcements,
}: {
  announcements: Announcement[];
}) {
  // The dismissed ids, as one string so the snapshot compares by value.
  const dismissed = useSyncExternalStore(
    subscribeToSiteNotificationDismissals,
    () =>
      announcements
        .map((announcement) => siteAnnouncementId(announcement))
        .filter((id) => isSiteNotificationDismissed(id))
        .join(" "),
    () => "",
  );
  const visible = announcements
    .map((announcement) => ({
      announcement,
      id: siteAnnouncementId(announcement),
    }))
    .filter(
      ({ announcement, id }) =>
        !canDismiss(announcement) || !dismissed.split(" ").includes(id),
    );
  if (visible.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      {visible.map(({ announcement, id }) => (
        <SiteAnnouncement
          key={id}
          content={announcement.content}
          tone={announcement.tone}
          link={announcement.link}
          dismissible={canDismiss(announcement)}
          collapsible={announcement.collapsible}
          onDismiss={() =>
            dismissSiteNotification(id, announcement.dismissalMs)
          }
        />
      ))}
    </div>
  );
}

/** Critical always stays; the others unless the admin pinned them. */
function canDismiss(announcement: Announcement) {
  return announcement.dismissible && announcement.tone !== "critical";
}

function useEnvAnnouncementMessage() {
  const { data: publicConfig } = usePublicConfig();
  return publicConfig?.siteNotificationMessage || null;
}

/**
 * Warns that the running build is a release candidate. It never folds, and a
 * dismissal lasts one day: everyone on an unstable build should keep being
 * reminded that it is one.
 */
function releaseCandidateAnnouncement(
  version: string | undefined,
): Announcement | null {
  if (!version || !RC_VERSION.test(version)) return null;
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  const hideReleaseLink = config.enterpriseFeatures.fullWhiteLabeling;
  // SPDX-SnippetEnd
  return {
    content: `**${version} is an unstable release candidate**, a playground for rough tests of upcoming features. Features may change or disappear, and the risk of data loss is high. We strongly advise using the latest stable version. If you do try release candidates, please share your feedback!`,
    tone: "warning",
    link: hideReleaseLink
      ? null
      : {
          text: "Release notes",
          url: `${RELEASES_URL}/platform-v${version.replace(/^v/, "")}`,
        },
    dismissible: true,
    dismissalMs: ONE_DAY_MS,
    collapsible: false,
  };
}

// Release candidates are tagged X.Y.Z-rc.N (with or without a leading v).
const RC_VERSION = /^v?\d+\.\d+\.\d+-rc\.\d+$/;

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

const RELEASES_URL = "https://github.com/archestra-ai/archestra/releases/tag";
