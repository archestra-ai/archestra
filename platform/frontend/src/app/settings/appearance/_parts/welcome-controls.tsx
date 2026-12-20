"use client";

import {
  ChevronRight,
  Code2,
  Eye,
  FileText,
  Info,
  Plus,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useId, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ExpirySelect } from "@/components/credential-billing/expiry-select";
import { Editor } from "@/components/editor";
import {
  SiteAnnouncement,
  type SiteAnnouncementTone,
} from "@/components/site-announcement";
import { StandardDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { FieldDescription } from "@/components/ui/field-description";
import { InlineNotice } from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  RadioGroup,
  RadioGroupItem,
  radioCardClass,
} from "@/components/ui/radio-group";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { formatBytes } from "@/lib/utils/format-bytes";
import { cn } from "@/lib/utils/tailwind";
import type {
  OnboardingWizardPageValue,
  OnboardingWizardValidationError,
  OnboardingWizardValue,
} from "./onboarding-wizards-editor.utils";

export function OnboardingGuide({
  wizard,
  errors,
  disabled,
  onChange,
}: {
  wizard: OnboardingWizardValue | null;
  errors: OnboardingWizardValidationError;
  disabled: boolean;
  onChange: (value: OnboardingWizardValue | null) => void;
}) {
  const id = useId();
  const [editing, setEditing] = useState<number | null>(null);
  const next = useRef(0);
  const keys = useRef<string[]>([]);
  const pages = wizard?.pages ?? [];
  while (keys.current.length < pages.length)
    keys.current.push(`${id}-${++next.current}`);
  keys.current.length = pages.length;
  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-2">
          <Label>Onboarding</Label>
          <FieldDescription>
            A step-by-step guide on the new chat page.
          </FieldDescription>
        </div>
        {wizard ? (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Remove onboarding guide"
            disabled={disabled}
            onClick={() => onChange(null)}
          >
            <Trash2 />
          </Button>
        ) : (
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() =>
              onChange({
                label: "Getting started",
                pages: [{ content: "", image: null }],
              })
            }
          >
            <Plus />
            <span>Add guide</span>
          </Button>
        )}
      </div>
      {wizard ? (
        <>
          <div className="space-y-2">
            <Label htmlFor={`${id}-label`}>Button label</Label>
            <FieldDescription id={`${id}-label-description`}>
              Text on the button that opens this guide.
            </FieldDescription>
            <Input
              id={`${id}-label`}
              aria-describedby={`${id}-label-description`}
              aria-invalid={!!errors.label}
              value={wizard.label}
              maxLength={25}
              disabled={disabled}
              placeholder="Getting started"
              onChange={(event) =>
                onChange({ ...wizard, label: event.target.value })
              }
            />
            {errors.label && <ValidationMessage message={errors.label} />}
          </div>
          <div className="space-y-2">
            <Label>Pages</Label>
            <div className="divide-y border-y">
              {pages.map((page, index) => (
                <div
                  key={keys.current[index]}
                  className="flex min-w-0 items-center gap-2 py-1"
                >
                  <UnstyledButton
                    aria-label={`${disabled ? "View" : "Edit"} onboarding page ${index + 1}`}
                    aria-haspopup="dialog"
                    onClick={() => setEditing(index)}
                    className="flex min-w-0 flex-1 items-center gap-3 rounded py-2 text-left hover:bg-muted/30 focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <span className="w-5 shrink-0 text-center font-mono text-xs text-muted-foreground">
                      {String(index + 1).padStart(2, "0")}
                    </span>
                    {page.image ? (
                      <img
                        src={page.image}
                        alt=""
                        className="size-6 shrink-0 rounded object-contain"
                      />
                    ) : (
                      <FileText className="size-4 shrink-0 text-muted-foreground" />
                    )}
                    <span className="min-w-0 flex-1 truncate text-sm">
                      {pageSummary(page)}
                    </span>
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                  </UnstyledButton>
                  {pages.length > 1 && (
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Remove onboarding page ${index + 1}`}
                      disabled={disabled}
                      onClick={() => {
                        keys.current.splice(index, 1);
                        onChange({
                          ...wizard,
                          pages: pages.filter((_, i) => i !== index),
                        });
                      }}
                    >
                      <X />
                    </Button>
                  )}
                </div>
              ))}
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs tabular-nums text-muted-foreground">
                {pages.length}/10 pages
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={disabled || pages.length >= 10}
                onClick={() => setEditing(pages.length)}
              >
                <Plus />
                <span>Add page</span>
              </Button>
            </div>
            {errors.pages && <ValidationMessage message={errors.pages} />}
          </div>
          {editing !== null && (
            <GuidePageDialog
              page={pages[editing] ?? { content: "", image: null }}
              number={editing + 1}
              disabled={disabled}
              onClose={() => setEditing(null)}
              onKeep={(page) => {
                if (disabled) return;
                onChange({
                  ...wizard,
                  pages:
                    editing < pages.length
                      ? pages.map((item, i) => (i === editing ? page : item))
                      : [...pages, page],
                });
                setEditing(null);
              }}
            />
          )}
        </>
      ) : (
        <FieldDescription>No onboarding guide configured.</FieldDescription>
      )}
    </div>
  );
}

export function SiteAnnouncementSetting({
  content,
  expiresAt,
  dismissible,
  tone,
  linkText,
  linkUrl,
  disabled,
  onChange,
  onRemove,
}: AnnouncementValue & {
  disabled: boolean;
  onChange: (value: AnnouncementValue) => void;
  onRemove: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const value = { content, expiresAt, dismissible, tone, linkText, linkUrl };
  return (
    <div className="space-y-3">
      <div className="space-y-2">
        <Label>Site notification</Label>
        <FieldDescription>
          An announcement shown above the title of every page.
        </FieldDescription>
      </div>
      {content.trim() ? (
        <div className="space-y-2">
          <SiteAnnouncement
            preview
            content={content}
            tone={tone}
            link={announcementLink(linkText, linkUrl)}
            dismissible={dismissible}
          />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <FieldDescription>
              {announcementFacts({ expiresAt, dismissible, tone })}
            </FieldDescription>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                aria-label={`${disabled ? "View" : "Edit"} site notification`}
                aria-haspopup="dialog"
                onClick={() => setEditing(true)}
              >
                <span>{disabled ? "View" : "Edit"}</span>
              </Button>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="Remove site notification"
                disabled={disabled}
                onClick={onRemove}
              >
                <Trash2 />
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <FieldDescription>No announcement configured.</FieldDescription>
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => setEditing(true)}
          >
            <Plus />
            <span>Add notification</span>
          </Button>
        </div>
      )}
      {editing && (
        <AnnouncementDialog
          value={value}
          disabled={disabled}
          onClose={() => setEditing(false)}
          onKeep={(next) => {
            if (disabled) return;
            onChange(next);
            setEditing(false);
          }}
        />
      )}
    </div>
  );
}

function GuidePageDialog({
  page,
  number,
  disabled,
  onClose,
  onKeep,
}: {
  page: OnboardingWizardPageValue;
  number: number;
  disabled: boolean;
  onClose: () => void;
  onKeep: (page: OnboardingWizardPageValue) => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState({
    content: page.content,
    image: page.image ?? null,
  });
  const [error, setError] = useState<string | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  return (
    <StandardDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`Onboarding page ${number}`}
      description="Content and image for this step."
      size="medium"
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            <span>{disabled ? "Done" : "Cancel"}</span>
          </Button>
          {!disabled && (
            <Button
              onClick={() => {
                if (!draft.content.trim() && !draft.image) {
                  setError("Add content or an image.");
                  return;
                }
                onKeep(draft);
              }}
            >
              <span>Keep page</span>
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        <MarkdownEditor
          id={`${id}-content`}
          label="Page content"
          description="Write the content for this step using Markdown."
          value={draft.content}
          disabled={disabled}
          onChange={(content) => {
            setDraft({ ...draft, content });
            setError(null);
          }}
        />
        {error && <ValidationMessage message={error} />}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            {draft.image && (
              <img
                src={draft.image}
                alt="Page illustration"
                className="size-8 rounded border object-contain"
              />
            )}
            <Button
              size="xs"
              variant="ghost"
              disabled={disabled}
              aria-describedby={`${id}-image-description`}
              onClick={() => input.current?.click()}
            >
              <Upload />
              <span>{draft.image ? "Replace image" : "Attach image"}</span>
            </Button>
            {/* A refused file takes the hint's place, so the row keeps its height. */}
            {imageError ? (
              <p
                id={`${id}-image-description`}
                role="alert"
                className="text-xs font-medium text-destructive"
              >
                {imageError}
              </p>
            ) : (
              <FieldDescription id={`${id}-image-description`}>
                Optional · PNG or GIF · 2 MB max
              </FieldDescription>
            )}
            {draft.image && (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="Remove image"
                disabled={disabled}
                onClick={() => {
                  setDraft({ ...draft, image: null });
                  setImageError(null);
                }}
              >
                <X />
              </Button>
            )}
            <Input
              ref={input}
              type="file"
              className="hidden"
              accept="image/png,image/gif"
              aria-label="Onboarding page image"
              aria-describedby={`${id}-image-description`}
              disabled={disabled}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (!file) return;
                if (!["image/png", "image/gif"].includes(file.type)) {
                  setImageError("Not a PNG or GIF file.");
                  return;
                }
                if (file.size > 2 * 1024 * 1024) {
                  setImageError(
                    `${formatBytes(file.size)} is too large. Max 2 MB.`,
                  );
                  return;
                }
                setImageError(null);
                const reader = new FileReader();
                reader.onload = () => {
                  setDraft((current) => ({
                    ...current,
                    image: String(reader.result),
                  }));
                  setError(null);
                };
                reader.readAsDataURL(file);
              }}
            />
          </div>
        </div>
      </div>
    </StandardDialog>
  );
}

type AnnouncementValue = {
  content: string;
  expiresAt: Date | null;
  dismissible: boolean;
  tone: SiteAnnouncementTone;
  linkText: string;
  linkUrl: string;
};

type AnnouncementErrors = {
  content?: string;
  linkText?: string;
  linkUrl?: string;
};

function AnnouncementDialog({
  value,
  disabled,
  onClose,
  onKeep,
}: {
  value: AnnouncementValue;
  disabled: boolean;
  onClose: () => void;
  onKeep: (value: AnnouncementValue) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  const [errors, setErrors] = useState<AnnouncementErrors>({});
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const critical = draft.tone === "critical";
  const length = draft.content.trim().length;
  const set = <K extends keyof AnnouncementValue>(
    field: K,
    next: AnnouncementValue[K],
  ) => {
    setDraft((current) => ({ ...current, [field]: next }));
    setErrors((current) => ({ ...current, [field]: undefined }));
  };
  return (
    <StandardDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Site notification"
      description="Edit the announcement shown across the app."
      size="medium"
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            <span>{disabled ? "Done" : "Cancel"}</span>
          </Button>
          {!disabled && (
            <Button
              onClick={() => {
                const found = validateAnnouncement(draft);
                if (Object.values(found).some(Boolean)) {
                  setErrors(found);
                  return;
                }
                onKeep({
                  ...draft,
                  linkText: draft.linkText.trim(),
                  linkUrl: draft.linkUrl.trim(),
                });
              }}
            >
              <span>Keep changes</span>
            </Button>
          )}
        </>
      }
    >
      <fieldset disabled={disabled} className="min-w-0 space-y-6">
        <div className="space-y-2">
          <Label htmlFor={`${id}-message`}>Message</Label>
          <Textarea
            id={`${id}-message`}
            aria-describedby={`${id}-message-count`}
            aria-invalid={!!errors.content}
            rows={3}
            value={draft.content}
            onChange={(event) => set("content", event.target.value)}
          />
          <div className="flex items-start justify-between gap-3">
            <div>
              {errors.content && <ValidationMessage message={errors.content} />}
            </div>
            <p
              id={`${id}-message-count`}
              className={cn(
                "shrink-0 text-xs tabular-nums",
                length > MESSAGE_SOFT_LIMIT
                  ? "text-destructive"
                  : "text-muted-foreground",
              )}
            >
              {length} / {MESSAGE_SOFT_LIMIT}
            </p>
          </div>
        </div>
        <div className="space-y-2">
          <Label id={`${id}-tone`}>Tone</Label>
          <RadioGroup
            aria-labelledby={`${id}-tone`}
            value={draft.tone}
            onValueChange={(tone) => set("tone", tone as SiteAnnouncementTone)}
            className="grid gap-2 sm:grid-cols-3"
          >
            {TONE_OPTIONS.map((option) => (
              <Label
                key={option.value}
                className={cn(
                  "flex cursor-pointer items-start gap-3 rounded-lg p-3 font-normal",
                  radioCardClass(),
                )}
              >
                <RadioGroupItem value={option.value} className="mt-0.5" />
                <span className="min-w-0 space-y-1">
                  <span className="block text-sm font-medium">
                    {option.label}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {option.description}
                  </span>
                </span>
              </Label>
            ))}
          </RadioGroup>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor={`${id}-link-text`}>Link text (optional)</Label>
            <Input
              id={`${id}-link-text`}
              aria-invalid={!!errors.linkText}
              value={draft.linkText}
              maxLength={80}
              placeholder="Release notes"
              onChange={(event) => set("linkText", event.target.value)}
            />
            {errors.linkText && <ValidationMessage message={errors.linkText} />}
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${id}-link-url`}>Link URL (optional)</Label>
            <Input
              id={`${id}-link-url`}
              type="url"
              aria-invalid={!!errors.linkUrl}
              value={draft.linkUrl}
              placeholder="https://"
              onChange={(event) => set("linkUrl", event.target.value)}
            />
            {errors.linkUrl && <ValidationMessage message={errors.linkUrl} />}
          </div>
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${id}-expiration`}>Expiration</Label>
          <FieldDescription>
            Optional. Times shown in {timeZone}.
          </FieldDescription>
          <ExpirySelect
            id={`${id}-expiration`}
            value={draft.expiresAt}
            onChange={(expiresAt) => set("expiresAt", expiresAt)}
          />
        </div>
        <div className="flex items-center justify-between gap-4">
          <div className="space-y-2">
            <Label htmlFor={`${id}-dismissible`}>Allow users to dismiss</Label>
            <FieldDescription id={`${id}-dismissible-description`}>
              {critical
                ? "Critical announcements can't be dismissed."
                : "When off, it has no close button and stays until you remove it or it expires."}
            </FieldDescription>
          </div>
          <Switch
            id={`${id}-dismissible`}
            checked={draft.dismissible && !critical}
            onCheckedChange={(checked) => set("dismissible", checked)}
            disabled={critical}
            aria-describedby={`${id}-dismissible-description`}
          />
        </div>
        <section aria-labelledby={`${id}-preview`} className="space-y-2">
          <h3 id={`${id}-preview`} className="text-sm font-medium">
            Preview
          </h3>
          {draft.content.trim() ? (
            <SiteAnnouncement
              preview
              content={draft.content}
              tone={draft.tone}
              link={announcementLink(draft.linkText, draft.linkUrl)}
              dismissible={draft.dismissible}
            />
          ) : (
            <FieldDescription>Write a message to see it here.</FieldDescription>
          )}
        </section>
      </fieldset>
    </StandardDialog>
  );
}

const MESSAGE_SOFT_LIMIT = 140;

const TONE_OPTIONS: {
  value: SiteAnnouncementTone;
  label: string;
  description: string;
}[] = [
  { value: "info", label: "Info", description: "News and updates" },
  { value: "warning", label: "Warning", description: "Something to act on" },
  {
    value: "critical",
    label: "Critical",
    description: "Can't be dismissed",
  },
];

function validateAnnouncement(value: AnnouncementValue): AnnouncementErrors {
  const text = value.linkText.trim();
  const url = value.linkUrl.trim();
  return {
    content: value.content.trim() ? undefined : "Enter a message.",
    linkText: !text && url ? "Enter the link text." : undefined,
    linkUrl:
      text && !url
        ? "Enter the link URL."
        : url && !isWebUrl(url)
          ? "Enter a URL that starts with https:// or http://."
          : undefined,
  };
}

function isWebUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

function announcementLink(text: string, url: string) {
  return text.trim() && url.trim()
    ? { text: text.trim(), url: url.trim() }
    : null;
}

function announcementFacts({
  expiresAt,
  dismissible,
  tone,
}: Pick<AnnouncementValue, "expiresAt" | "dismissible" | "tone">) {
  const expiry = expiresAt
    ? `${expiresAt.getTime() < Date.now() ? "Expired" : "Expires"} ${formatExpiration(expiresAt)}.`
    : "No expiration.";
  return dismissible && tone !== "critical"
    ? expiry
    : `${expiry} Users can't dismiss it.`;
}

function MarkdownEditor({
  id,
  label,
  description,
  value,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  description: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const [preview, setPreview] = useState(false);
  const [height, setHeight] = useState(120);
  const action = preview ? "Back to Markdown editor" : "Preview Markdown";
  return (
    <div className="space-y-2">
      <Label id={`${id}-label`}>{label}</Label>
      <FieldDescription id={`${id}-description`}>
        {description}
      </FieldDescription>
      <fieldset
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-description`}
        className="min-w-0 overflow-hidden rounded-md border border-input"
      >
        <div className="flex h-8 items-center justify-between border-b bg-muted/30 px-1">
          <span className="px-2 text-xs text-muted-foreground">
            {preview ? "Preview" : "Markdown"}
          </span>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={action}
                aria-pressed={preview}
                aria-controls={`${id}-editor`}
                onClick={() => setPreview(!preview)}
              >
                {preview ? <Code2 /> : <Eye />}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{action}</TooltipContent>
          </Tooltip>
        </div>
        <div id={`${id}-editor`} style={{ height }}>
          <div className={preview ? "hidden" : "h-full"}>
            <Editor
              height="100%"
              language="markdown"
              value={value}
              onChange={(content) => {
                if (!disabled) onChange(content ?? "");
              }}
              loading={<Skeleton className="h-full rounded-none" />}
              onMount={(editor) => {
                const syncHeight = () =>
                  setHeight(
                    Math.min(320, Math.max(120, editor.getContentHeight())),
                  );
                syncHeight();
                editor.onDidContentSizeChange(syncHeight);
                if (!disabled) editor.focus();
              }}
              options={{
                ariaLabel: label,
                readOnly: disabled,
                minimap: { enabled: false },
                lineNumbers: "off",
                lineDecorationsWidth: 12,
                lineNumbersMinChars: 0,
                folding: false,
                glyphMargin: false,
                scrollBeyondLastLine: false,
                wordWrap: "on",
                fontSize: 13,
                lineHeight: 20,
                padding: { top: 10, bottom: 10 },
                renderLineHighlight: "none",
                overviewRulerLanes: 0,
                hideCursorInOverviewRuler: true,
                automaticLayout: true,
                quickSuggestions: false,
                wordBasedSuggestions: "off",
                scrollbar: { alwaysConsumeMouseWheel: false },
                // Monaco's EditContext input does not work in Radix dialogs.
                editContext: false,
              }}
            />
          </div>
          {preview && (
            <section
              aria-label={`${label} preview`}
              className="h-full min-w-0 overflow-y-auto px-3 py-2 text-sm wrap-anywhere [&_p]:my-2 [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-muted [&_pre]:p-3 [&_h1]:text-lg [&_h1]:font-semibold [&_h2]:font-semibold [&_a]:text-primary [&_a]:underline"
            >
              <ReactMarkdown remarkPlugins={[remarkGfm]}>
                {value.trim() || "No content to preview."}
              </ReactMarkdown>
            </section>
          )}
        </div>
      </fieldset>
    </div>
  );
}

function ValidationMessage({ message }: { message: string }) {
  return (
    <InlineNotice variant="error">
      <Info />
      <span className="font-medium">{message}</span>
    </InlineNotice>
  );
}

function pageSummary(page: OnboardingWizardPageValue) {
  return (
    page.content
      .trim()
      .split("\n")[0]
      .replace(/^#+\s*/, "") || (page.image ? "Image only" : "Empty page")
  );
}

function formatExpiration(value: Date) {
  return value.toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}
