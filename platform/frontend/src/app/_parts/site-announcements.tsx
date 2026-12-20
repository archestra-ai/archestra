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
          onDismiss={() => dismissSiteNotification(id)}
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
 * Warns that the running build is a release candidate. Its id hashes the
 * version, so the next release candidate shows it again.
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
    content: `Release candidate ${version}. Features may change before the stable release.`,
    tone: "warning",
    link: hideReleaseLink
      ? null
      : {
          text: "Release notes",
          url: `${RELEASES_URL}/platform-v${version.replace(/^v/, "")}`,
        },
    dismissible: true,
  };
}

// Release candidates are tagged X.Y.Z-rc.N (with or without a leading v).
const RC_VERSION = /^v?\d+\.\d+\.\d+-rc\.\d+$/;

const RELEASES_URL = "https://github.com/archestra-ai/archestra/releases/tag";
