"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { X } from "lucide-react";
import { useEffect, useState } from "react";
import { validateChatLink } from "@/app/settings/appearance/_parts/chat-links-editor.utils";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Field, Input } from "@/components/kit/field";
import { LoadError } from "@/components/kit/load-error";
import { Notice } from "@/components/kit/notice";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import {
  ROW_ACTION_CLASS,
  RowList,
  RowListAdd,
} from "@/components/kit/row-list";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { Switch } from "@/components/kit/switch";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import { SmallTeamTierBanner } from "@/components/small-team-tier-banner";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useOrganizationWithImages } from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import { useRowKeys } from "../_parts/row-keys";
import { useAppearanceFields } from "../_parts/use-appearance-fields";

type Organization = archestraApiTypes.GetOrganizationResponses["200"];

/**
 * Chat: what an empty chat offers (prompts in its input, shortcut links)
 * and what a failed response says. Edited in place; the save bar saves only
 * these fields.
 */
export default function NextChatAppearancePage() {
  usePageTitle("Chat");
  const { data: canRead } = useHasPermissions({
    organizationSettings: ["read"],
  });
  const { data: canEdit } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const organization = useOrganizationWithImages(canRead === true);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title="Chat" />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        {organization.data ? (
          <ChatForm
            organization={organization.data}
            canEdit={canEdit === true}
          />
        ) : organization.isError ? (
          <LoadError
            title="Couldn't load chat settings"
            error={organization.error}
            onRetry={() => void organization.refetch()}
          />
        ) : (
          <SectionStack>
            <Skeleton className="h-40 w-full" />
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-40 w-full" />
          </SectionStack>
        )}
      </div>
    </div>
  );
}

// === Internal helpers

const MAX_PROMPTS = 20;
const MAX_LINKS = 3;

/** The page's sections, by the fields each one holds, as the save bar names them. */
const SECTIONS = [
  { name: "Prompts", fields: ["chatPlaceholders", "animateChatPlaceholders"] },
  { name: "Links", fields: ["chatLinks"] },
  {
    name: "Chat errors",
    fields: ["chatErrorSupportMessage", "slimChatErrorUi"],
  },
] as const;

function ChatForm({
  organization,
  canEdit,
}: {
  organization: Organization;
  canEdit: boolean;
}) {
  const { draft, set, changes, discard, save, saving } = useAppearanceFields({
    organization,
    sections: SECTIONS,
    canEdit,
    messages: ["Chat settings saved", "Couldn't save chat settings"],
  });
  // Errors on an unfinished link show once Save was pressed.
  const [tried, setTried] = useState(false);
  const linkErrors = draft.chatLinks.map((link) =>
    validateChatLink(link, { requireComplete: tried }),
  );
  const linksInvalid = draft.chatLinks.some((link) => {
    const error = validateChatLink(link, { requireComplete: true });
    return !!error.label || !!error.url;
  });
  const problem = linksInvalid ? "Finish or remove the unfinished link." : null;

  const onSave = async () => {
    setTried(true);
    if (problem) {
      focusFirstError();
      return;
    }
    if (await save()) setTried(false);
  };
  const onDiscard = () => {
    discard();
    setTried(false);
  };

  return (
    <>
      <UnsavedPageGuard changes={changes} onSave={() => void onSave()} />
      <SectionStack>
        <SmallTeamTierBanner />
        {!canEdit && (
          <Notice tone="info">
            Your role can't change organization settings.
          </Notice>
        )}
        <Section title="Prompts">
          <div className="space-y-3">
            <PromptList
              values={draft.chatPlaceholders}
              disabled={!canEdit}
              onChange={(value) => set("chatPlaceholders", value)}
            />
            <Switch
              label="Animate prompts"
              checked={draft.animateChatPlaceholders}
              disabled={!canEdit}
              onCheckedChange={(value) => set("animateChatPlaceholders", value)}
            />
          </div>
        </Section>
        <Section title="Links">
          <LinkList
            values={draft.chatLinks}
            errors={linkErrors}
            disabled={!canEdit}
            onChange={(value) => set("chatLinks", value)}
          />
        </Section>
        <Section title="Chat errors">
          <Card>
            <fieldset disabled={!canEdit} className="min-w-0 space-y-4">
              <Field
                label="Support message"
                hint="Shown when a chat response fails."
                optional
              >
                <Input
                  value={draft.chatErrorSupportMessage}
                  maxLength={500}
                  placeholder="Contact your support team for assistance"
                  onChange={(event) =>
                    set("chatErrorSupportMessage", event.target.value)
                  }
                />
              </Field>
              <Switch
                label="Show provider, model and technical details"
                checked={!draft.slimChatErrorUi}
                onCheckedChange={(details) => set("slimChatErrorUi", !details)}
              />
            </fieldset>
          </Card>
        </Section>
      </SectionStack>
      {canEdit && (
        <SaveBar
          changes={changes}
          problem={tried ? problem : null}
          saving={saving}
          onDiscard={onDiscard}
          onSave={() => void onSave()}
        />
      )}
    </>
  );
}

/**
 * The prompts an empty chat input cycles through, one input per row. With
 * none, the app's default prompt shows.
 */
function PromptList({
  values,
  disabled,
  onChange,
}: {
  values: string[];
  disabled: boolean;
  onChange: (values: string[]) => void;
}) {
  const keys = useRowKeys(values.length);
  const [focusLast, setFocusLast] = useState(false);
  useEffect(() => {
    if (!focusLast) return;
    setFocusLast(false);
    document
      .querySelector<HTMLInputElement>(`[aria-label="Prompt ${values.length}"]`)
      ?.focus();
  }, [focusLast, values.length]);
  return (
    <RowList
      add={
        !disabled && (
          <RowListAdd
            icon={values.length >= MAX_PROMPTS ? null : undefined}
            disabled={values.length >= MAX_PROMPTS}
            onClick={() => {
              onChange([...values, ""]);
              setFocusLast(true);
            }}
          >
            {values.length >= MAX_PROMPTS
              ? `${MAX_PROMPTS} prompts, the most there can be`
              : "Add prompt"}
          </RowListAdd>
        )
      }
    >
      {values.map((value, index) => (
        <EditableRow
          key={keys[index]}
          removeLabel={`Remove prompt ${index + 1}`}
          disabled={disabled}
          onRemove={() => {
            keys.splice(index, 1);
            onChange(values.filter((_, i) => i !== index));
          }}
        >
          <Input
            aria-label={`Prompt ${index + 1}`}
            value={value}
            maxLength={80}
            placeholder="Ask a question…"
            disabled={disabled}
            onChange={(event) =>
              onChange(
                values.map((item, i) =>
                  i === index ? event.target.value : item,
                ),
              )
            }
          />
        </EditableRow>
      ))}
    </RowList>
  );
}

type ChatLink = { label: string; url: string };

/** Up to three shortcuts on a new chat: a label and where it goes. */
function LinkList({
  values,
  errors,
  disabled,
  onChange,
}: {
  values: ChatLink[];
  errors: { label?: string; url?: string }[];
  disabled: boolean;
  onChange: (values: ChatLink[]) => void;
}) {
  const keys = useRowKeys(values.length);
  const change = (index: number, next: Partial<ChatLink>) =>
    onChange(
      values.map((item, i) => (i === index ? { ...item, ...next } : item)),
    );
  return (
    <RowList
      add={
        !disabled && (
          <RowListAdd
            icon={values.length >= MAX_LINKS ? null : undefined}
            disabled={values.length >= MAX_LINKS}
            onClick={() => onChange([...values, { label: "", url: "" }])}
          >
            {values.length >= MAX_LINKS
              ? `${MAX_LINKS} links, the most there can be`
              : "Add link"}
          </RowListAdd>
        )
      }
    >
      {values.map((link, index) => {
        const error = errors[index]?.label || errors[index]?.url;
        const errorId = `${keys[index]}-error`;
        return (
          <EditableRow
            key={keys[index]}
            removeLabel={`Remove link ${index + 1}`}
            disabled={disabled}
            error={error ? <span id={errorId}>{error}</span> : null}
            onRemove={() => {
              keys.splice(index, 1);
              onChange(values.filter((_, i) => i !== index));
            }}
          >
            <div className="grid min-w-0 flex-1 gap-2 @md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
              <Input
                aria-label={`Link ${index + 1} label`}
                aria-invalid={!!errors[index]?.label}
                aria-describedby={error ? errorId : undefined}
                value={link.label}
                maxLength={25}
                placeholder="Help Center"
                disabled={disabled}
                onChange={(event) =>
                  change(index, { label: event.target.value })
                }
              />
              <Input
                type="url"
                aria-label={`Link ${index + 1} URL`}
                aria-invalid={!!errors[index]?.url}
                aria-describedby={error ? errorId : undefined}
                value={link.url}
                maxLength={2000}
                placeholder="https://…"
                disabled={disabled}
                onChange={(event) => change(index, { url: event.target.value })}
              />
            </div>
          </EditableRow>
        );
      })}
    </RowList>
  );
}

/** A list row that is typed into, with remove on the right. */
function EditableRow({
  children,
  removeLabel,
  disabled,
  error,
  onRemove,
}: {
  children: React.ReactNode;
  removeLabel: string;
  disabled: boolean;
  error?: React.ReactNode;
  onRemove: () => void;
}) {
  return (
    <div className="@container px-4 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <div className="min-w-0 flex-1">{children}</div>
        {!disabled && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            icon
            className={cn("shrink-0 text-muted-foreground", ROW_ACTION_CLASS)}
            aria-label={removeLabel}
            onClick={onRemove}
          >
            <X aria-hidden />
          </Button>
        )}
      </div>
      {error && <p className="mt-2 text-xs text-danger">{error}</p>}
    </div>
  );
}

function focusFirstError() {
  requestAnimationFrame(() =>
    document.querySelector<HTMLElement>("[aria-invalid=true]")?.focus(),
  );
}
