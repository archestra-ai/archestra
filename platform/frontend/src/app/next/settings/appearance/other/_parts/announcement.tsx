"use client";

import { Clock } from "lucide-react";
import { ExpirySelect } from "@/components/credential-billing/expiry-select";
import { CHIP_TRIGGER_CLASS, Chip } from "@/components/kit/chip";
import { ChoiceCards } from "@/components/kit/choice-card";
import { Field, Input, Label, Textarea } from "@/components/kit/field";
import { Switch } from "@/components/kit/switch";
import {
  SiteAnnouncement,
  type SiteAnnouncementTone,
} from "@/components/site-announcement";
import { cn } from "@/lib/utils/tailwind";

export type Announcement = {
  content: string;
  expiresAt: Date | null;
  dismissible: boolean;
  tone: SiteAnnouncementTone;
  linkText: string;
  linkUrl: string;
};

export type AnnouncementErrors = Partial<
  Record<"content" | "linkText" | "linkUrl", string>
>;

export const EMPTY_ANNOUNCEMENT: Announcement = {
  content: "",
  expiresAt: null,
  dismissible: true,
  tone: "info",
  linkText: "",
  linkUrl: "",
};

/** The announcement as every page shows it, with its expiry and dismissal. */
export function AnnouncementPreview({ value }: { value: Announcement }) {
  const expired = !!value.expiresAt && value.expiresAt.getTime() < Date.now();
  return (
    <div className="min-w-0 space-y-3">
      <SiteAnnouncement
        preview
        content={value.content}
        tone={value.tone}
        link={announcementLink(value)}
        dismissible={value.dismissible && value.tone !== "critical"}
      />
      <div className="flex flex-wrap gap-2">
        <Chip
          icon={<Clock aria-hidden />}
          tone={expired ? "warning" : "neutral"}
        >
          {value.expiresAt
            ? `${expired ? "Expired" : "Expires"} ${formatDate(value.expiresAt)}`
            : "Never expires"}
        </Chip>
        {(!value.dismissible || value.tone === "critical") && (
          <Chip>Can't be dismissed</Chip>
        )}
      </div>
    </div>
  );
}

/** The announcement's fields, edited in place, with a live preview. */
export function AnnouncementFields({
  value,
  errors,
  disabled,
  onChange,
}: {
  value: Announcement;
  errors: AnnouncementErrors;
  disabled: boolean;
  onChange: (next: Partial<Announcement>) => void;
}) {
  const critical = value.tone === "critical";
  const length = value.content.trim().length;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-4">
      <Field label="Message" error={errors.content}>
        <Textarea
          rows={3}
          value={value.content}
          onChange={(event) => onChange({ content: event.target.value })}
        />
      </Field>
      <p
        className={cn(
          "-mt-2 text-right text-xs tabular-nums",
          length > MESSAGE_SOFT_LIMIT ? "text-danger" : "text-muted-foreground",
        )}
      >
        {length} / {MESSAGE_SOFT_LIMIT}
      </p>
      <div className="space-y-2">
        <Label id="announcement-tone">Tone</Label>
        <ChoiceCards
          aria-labelledby="announcement-tone"
          options={TONE_OPTIONS}
          value={value.tone}
          disabled={disabled}
          onValueChange={(tone) => onChange({ tone })}
        />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Link text" optional error={errors.linkText}>
          <Input
            value={value.linkText}
            maxLength={80}
            placeholder="Release notes"
            onChange={(event) => onChange({ linkText: event.target.value })}
          />
        </Field>
        <Field label="Link URL" optional error={errors.linkUrl}>
          <Input
            type="url"
            value={value.linkUrl}
            placeholder="https://"
            onChange={(event) => onChange({ linkUrl: event.target.value })}
          />
        </Field>
      </div>
      <Field label="Expires" hint={`Times are in ${timeZone}.`}>
        <ExpirySelect
          value={value.expiresAt}
          onChange={(expiresAt) => onChange({ expiresAt })}
          triggerClassName={cn(
            CHIP_TRIGGER_CLASS,
            "h-8 w-full justify-between",
          )}
          inlineLabel
        />
      </Field>
      <div className="space-y-1">
        <Switch
          label="People can dismiss it"
          checked={value.dismissible && !critical}
          disabled={disabled || critical}
          onCheckedChange={(dismissible) => onChange({ dismissible })}
        />
        <p className="pl-10 text-xs text-muted-foreground">
          {critical
            ? "A critical announcement can't be dismissed."
            : "When off, it stays until you remove it or it expires."}
        </p>
      </div>
      {value.content.trim() && (
        <div className="space-y-2">
          <Label>Preview</Label>
          <SiteAnnouncement
            preview
            content={value.content}
            tone={value.tone}
            link={announcementLink(value)}
            dismissible={value.dismissible && value.tone !== "critical"}
          />
        </div>
      )}
    </fieldset>
  );
}

/** Why the announcement can't be saved as it stands, field by field. */
export function validateAnnouncement(value: Announcement): AnnouncementErrors {
  const text = value.linkText.trim();
  const url = value.linkUrl.trim();
  const errors: AnnouncementErrors = {};
  if (!value.content.trim()) errors.content = "Enter a message.";
  if (!text && url) errors.linkText = "Enter the link text.";
  if (text && !url) errors.linkUrl = "Enter the link URL.";
  else if (url && !isWebUrl(url))
    errors.linkUrl = "Enter a URL that starts with https:// or http://.";
  return errors;
}

/** The link only when both its text and its address are set. */
export function announcementLink(value: Announcement) {
  const text = value.linkText.trim();
  const url = value.linkUrl.trim();
  return text && url ? { text, url } : null;
}

// === Internal helpers

const MESSAGE_SOFT_LIMIT = 140;

const TONE_OPTIONS: {
  value: SiteAnnouncementTone;
  title: string;
  description: string;
}[] = [
  { value: "info", title: "Info", description: "News and updates" },
  { value: "warning", title: "Warning", description: "Something to act on" },
  { value: "critical", title: "Critical", description: "Can't be dismissed" },
];

function isWebUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

function formatDate(value: Date) {
  return value.toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}
