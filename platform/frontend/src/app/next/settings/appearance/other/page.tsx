"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { validateOnboardingWizard } from "@/app/settings/appearance/_parts/onboarding-wizards-editor.utils";
import { Button } from "@/components/kit/button";
import {
  CARD_ACTION_CLASS,
  Card,
  EditCard,
  FactCard,
} from "@/components/kit/card";
import { LoadError } from "@/components/kit/load-error";
import { Notice } from "@/components/kit/notice";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import { SmallTeamTierBanner } from "@/components/small-team-tier-banner";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useOrganizationWithImages } from "@/lib/organization.query";
import {
  useCreateSiteNotification,
  useDeleteSiteNotification,
  useSiteNotification,
  useUpdateSiteNotification,
} from "@/lib/site-notification.query";
import { cn } from "@/lib/utils/tailwind";
import { useAppearanceFields } from "../_parts/use-appearance-fields";
import {
  type Announcement,
  AnnouncementFields,
  AnnouncementPreview,
  announcementLink,
  EMPTY_ANNOUNCEMENT,
  validateAnnouncement,
} from "./_parts/announcement";
import { NEW_GUIDE, OnboardingGuideEditor } from "./_parts/onboarding-guide";

type Organization = archestraApiTypes.GetOrganizationResponses["200"];
type Notification =
  archestraApiTypes.GetSiteNotificationSettingsResponses["200"];

/**
 * Appearance: the onboarding guide a new chat offers, and the announcement
 * shown above every page. Edited in place; the save bar saves only these.
 */
export default function NextAppearancePage() {
  usePageTitle("Appearance");
  const { data: canRead } = useHasPermissions({
    organizationSettings: ["read"],
  });
  const { data: canEdit } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const organization = useOrganizationWithImages(canRead === true);
  const notification = useSiteNotification({ enabled: canRead === true });
  const loadError = organization.isError || notification.isError;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title="Appearance" />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        {organization.data && notification.data !== undefined ? (
          <AppearanceForm
            organization={organization.data}
            notification={notification.data}
            canEdit={canEdit === true}
          />
        ) : loadError ? (
          <LoadError
            title="Couldn't load appearance settings"
            error={organization.error ?? notification.error}
            onRetry={() => {
              void organization.refetch();
              void notification.refetch();
            }}
          />
        ) : (
          <SectionStack>
            <Skeleton className="h-40 w-full" />
            <Skeleton className="h-32 w-full" />
          </SectionStack>
        )}
      </div>
    </div>
  );
}

// === Internal helpers

const GUIDE = "Onboarding guide";
const ANNOUNCEMENT = "Site announcement";

const SECTIONS = [{ name: GUIDE, fields: ["onboardingWizard"] }] as const;

function AppearanceForm({
  organization,
  notification,
  canEdit,
}: {
  organization: Organization;
  notification: Notification | null;
  canEdit: boolean;
}) {
  const guide = useAppearanceFields({
    organization,
    sections: SECTIONS,
    canEdit,
    messages: ["Onboarding guide saved", "Couldn't save the onboarding guide"],
  });
  const wizard = guide.draft.onboardingWizard;

  // The announcement: what is saved, and the draft over it (null: removed).
  const savedAnnouncement = toAnnouncement(notification);
  const [announcementEdit, setAnnouncementEdit] = useState<
    Announcement | null | undefined
  >(undefined);
  const announcement =
    announcementEdit === undefined ? savedAnnouncement : announcementEdit;
  const [editingAnnouncement, setEditingAnnouncement] = useState(false);
  const announcementChanged =
    JSON.stringify(announcement) !== JSON.stringify(savedAnnouncement);
  const createNotification = useCreateSiteNotification();
  const updateNotification = useUpdateSiteNotification();
  const deleteNotification = useDeleteSiteNotification();
  const [saving, setSaving] = useState(false);

  const changes = [
    ...guide.changes,
    ...(announcementChanged ? [ANNOUNCEMENT] : []),
  ];
  const [tried, setTried] = useState(false);
  const guideErrors = validateOnboardingWizard(wizard, {
    requireComplete: tried,
  });
  const guideComplete = validateOnboardingWizard(wizard, {
    requireComplete: true,
  });
  const announcementErrors =
    announcement && announcementChanged
      ? validateAnnouncement(announcement)
      : {};
  const problem =
    guideComplete.label || guideComplete.pages
      ? "Finish the onboarding guide."
      : Object.values(announcementErrors).some(Boolean)
        ? "Finish the site announcement."
        : null;

  const discard = () => {
    guide.discard();
    setAnnouncementEdit(undefined);
    setEditingAnnouncement(false);
    setTried(false);
  };

  const save = async () => {
    setTried(true);
    if (!canEdit || saving || changes.length === 0) return;
    if (problem) {
      if (Object.values(announcementErrors).some(Boolean))
        setEditingAnnouncement(true);
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>("[aria-invalid=true]")?.focus(),
      );
      return;
    }
    setSaving(true);
    try {
      if (guide.changes.length > 0 && !(await guide.save())) return;
      if (announcementChanged) {
        if (!announcement) {
          if (
            notification &&
            !(await deleteNotification.mutateAsync({
              path: { id: notification.id },
            }))
          )
            return;
        } else {
          const link = announcementLink(announcement);
          const body = {
            content: announcement.content.trim(),
            // A critical announcement stays until it expires or is removed.
            dismissible:
              announcement.dismissible && announcement.tone !== "critical",
            tone: announcement.tone,
            linkText: link?.text ?? null,
            linkUrl: link?.url ?? null,
          };
          const result = notification
            ? await updateNotification.mutateAsync({
                path: { id: notification.id },
                body: {
                  ...body,
                  expiresAt: announcement.expiresAt?.toISOString() ?? null,
                  isActive: true,
                },
              })
            : await createNotification.mutateAsync({
                ...body,
                expiresAt: announcement.expiresAt?.toISOString(),
              });
          if (!result) return;
        }
        setAnnouncementEdit(undefined);
        setEditingAnnouncement(false);
      }
      setTried(false);
    } finally {
      setSaving(false);
    }
  };

  const removeButton = (label: string, onClick: () => void) =>
    canEdit && (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        icon
        aria-label={label}
        className={cn("text-muted-foreground", CARD_ACTION_CLASS)}
        onClick={onClick}
      >
        <Trash2 aria-hidden />
      </Button>
    );

  return (
    <>
      <UnsavedPageGuard changes={changes} onSave={() => void save()} />
      <SectionStack>
        <SmallTeamTierBanner />
        {!canEdit && (
          <Notice tone="info">
            Your role can't change organization settings.
          </Notice>
        )}
        <Section
          title={GUIDE}
          aside={
            wizard &&
            removeButton("Remove onboarding guide", () =>
              guide.set("onboardingWizard", null),
            )
          }
          open={!!wizard}
          action={canEdit ? "Add onboarding guide" : undefined}
          onOpen={() => guide.set("onboardingWizard", NEW_GUIDE)}
          summary="No onboarding guide."
        >
          {wizard && (
            <OnboardingGuideEditor
              wizard={wizard}
              errors={guideErrors}
              disabled={!canEdit}
              onChange={(value) => guide.set("onboardingWizard", value)}
            />
          )}
        </Section>
        <Section
          title={ANNOUNCEMENT}
          aside={
            announcement &&
            !editingAnnouncement &&
            removeButton("Remove site announcement", () =>
              setAnnouncementEdit(null),
            )
          }
          open={!!announcement}
          action={canEdit ? "Add announcement" : undefined}
          onOpen={() => {
            setAnnouncementEdit(EMPTY_ANNOUNCEMENT);
            setEditingAnnouncement(true);
          }}
          summary="No announcement."
        >
          {announcement &&
            (editingAnnouncement ? (
              <EditCard
                onCancel={() => {
                  setAnnouncementEdit(undefined);
                  setEditingAnnouncement(false);
                }}
              >
                <AnnouncementFields
                  value={announcement}
                  errors={tried ? announcementErrors : {}}
                  disabled={!canEdit}
                  onChange={(next) =>
                    setAnnouncementEdit({ ...announcement, ...next })
                  }
                />
              </EditCard>
            ) : canEdit ? (
              <FactCard onEdit={() => setEditingAnnouncement(true)}>
                <AnnouncementPreview value={announcement} />
              </FactCard>
            ) : (
              <Card>
                <AnnouncementPreview value={announcement} />
              </Card>
            ))}
        </Section>
      </SectionStack>
      {canEdit && (
        <SaveBar
          changes={changes}
          problem={tried ? problem : null}
          saving={saving}
          onDiscard={discard}
          onSave={() => void save()}
        />
      )}
    </>
  );
}

function toAnnouncement(
  notification: Notification | null,
): Announcement | null {
  if (!notification?.content) return null;
  return {
    content: notification.content,
    expiresAt: notification.expiresAt ? new Date(notification.expiresAt) : null,
    dismissible: notification.dismissible ?? true,
    tone: notification.tone ?? "info",
    linkText: notification.linkText ?? "",
    linkUrl: notification.linkUrl ?? "",
  };
}
