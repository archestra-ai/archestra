"use client";

import { Code2, Eye, FileText, ImagePlus, X } from "lucide-react";
import { useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type {
  OnboardingWizardPageValue,
  OnboardingWizardValidationError,
  OnboardingWizardValue,
} from "@/app/settings/appearance/_parts/onboarding-wizards-editor.utils";
import { Editor } from "@/components/editor";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Dialog } from "@/components/kit/dialog";
import { Field, Input, Label } from "@/components/kit/field";
import { RowList, RowListAdd, RowListItem } from "@/components/kit/row-list";
import { Skeleton } from "@/components/kit/skeleton";
import { formatBytes } from "@/lib/utils/format-bytes";
import { useRowKeys } from "../../_parts/row-keys";

const MAX_PAGES = 10;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

/**
 * The guide's button label, then its pages, one row each. A row opens the
 * page in a dialog (Markdown and an optional image); "Keep page" puts it
 * back in the draft, which the page's save bar saves.
 */
export function OnboardingGuideEditor({
  wizard,
  errors,
  disabled,
  onChange,
}: {
  wizard: OnboardingWizardValue;
  errors: OnboardingWizardValidationError;
  disabled: boolean;
  onChange: (value: OnboardingWizardValue) => void;
}) {
  const keys = useRowKeys(wizard.pages.length);
  const [editing, setEditing] = useState<number | null>(null);
  const pages = wizard.pages;
  return (
    <div className="space-y-3">
      <Card>
        <Field
          label="Button label"
          hint="On the button that opens the guide on a new chat."
          error={errors.label}
        >
          <Input
            value={wizard.label}
            maxLength={25}
            placeholder="Getting started"
            disabled={disabled}
            onChange={(event) =>
              onChange({ ...wizard, label: event.target.value })
            }
          />
        </Field>
      </Card>
      <RowList
        aria-label="Guide pages"
        add={
          !disabled && (
            <RowListAdd
              icon={pages.length >= MAX_PAGES ? null : undefined}
              disabled={pages.length >= MAX_PAGES}
              onClick={() => setEditing(pages.length)}
            >
              {pages.length >= MAX_PAGES
                ? `${MAX_PAGES} pages, the most a guide can have`
                : "Add page"}
            </RowListAdd>
          )
        }
      >
        {pages.map((page, index) => (
          <RowListItem
            key={keys[index]}
            icon={
              page.image ? (
                <img
                  src={page.image}
                  alt=""
                  className="size-4 rounded-sm object-contain"
                />
              ) : (
                <FileText aria-hidden />
              )
            }
            title={`${index + 1}. ${pageSummary(page)}`}
            onOpen={() => setEditing(index)}
            onRemove={
              !disabled && pages.length > 1
                ? () => {
                    keys.splice(index, 1);
                    onChange({
                      ...wizard,
                      pages: pages.filter((_, i) => i !== index),
                    });
                  }
                : undefined
            }
            removeLabel={`Remove page ${index + 1}`}
            holdRemove={!disabled}
          />
        ))}
      </RowList>
      {errors.pages && (
        <p role="alert" className="text-xs text-danger">
          {errors.pages}
        </p>
      )}
      {editing !== null && (
        <GuidePageDialog
          page={pages[editing] ?? { content: "", image: null }}
          number={editing + 1}
          disabled={disabled}
          onClose={() => setEditing(null)}
          onKeep={(page) => {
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
    </div>
  );
}

/** A new guide, before its first page is written. */
export const NEW_GUIDE: OnboardingWizardValue = {
  label: "Getting started",
  pages: [],
};

// === Internal helpers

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
  const fileInput = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState({
    content: page.content,
    image: page.image ?? null,
  });
  const [error, setError] = useState<string | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`Page ${number}`}
      size="lg"
      onSubmit={() => {
        if (disabled) return onClose();
        if (!draft.content.trim() && !draft.image) {
          setError("Write something or attach an image.");
          return;
        }
        onKeep(draft);
      }}
      footer={
        disabled ? (
          <Button type="submit">Done</Button>
        ) : (
          <>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary">
              Keep page
            </Button>
          </>
        )
      }
    >
      <div className="space-y-4">
        <MarkdownField
          value={draft.content}
          disabled={disabled}
          error={error}
          onChange={(content) => {
            setDraft((current) => ({ ...current, content }));
            setError(null);
          }}
        />
        <div className="space-y-2">
          <Label>
            Image
            <span className="font-normal text-muted-foreground">
              (optional)
            </span>
          </Label>
          <div className="flex flex-wrap items-center gap-2">
            {draft.image && (
              <img
                src={draft.image}
                alt="Page illustration"
                className="size-8 rounded-md border object-contain"
              />
            )}
            {!disabled && (
              <Button type="button" onClick={() => fileInput.current?.click()}>
                <ImagePlus aria-hidden />
                <span>{draft.image ? "Replace image" : "Attach image"}</span>
              </Button>
            )}
            {draft.image && !disabled && (
              <Button
                type="button"
                variant="ghost"
                icon
                aria-label="Remove image"
                onClick={() => {
                  setDraft((current) => ({ ...current, image: null }));
                  setImageError(null);
                }}
              >
                <X aria-hidden />
              </Button>
            )}
            {imageError ? (
              <p role="alert" className="text-xs text-danger">
                {imageError}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">
                PNG or GIF, up to 2 MB
              </p>
            )}
            <input
              ref={fileInput}
              type="file"
              hidden
              accept="image/png,image/gif"
              aria-label="Page image"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (!file) return;
                if (!["image/png", "image/gif"].includes(file.type)) {
                  setImageError("Not a PNG or GIF file.");
                  return;
                }
                if (file.size > MAX_IMAGE_BYTES) {
                  setImageError(
                    `${formatBytes(file.size)} is too large. The most is 2 MB.`,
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
    </Dialog>
  );
}

/** The page's Markdown, with a toggle to read it rendered. */
function MarkdownField({
  value,
  disabled,
  error,
  onChange,
}: {
  value: string;
  disabled: boolean;
  error: string | null;
  onChange: (value: string) => void;
}) {
  const [preview, setPreview] = useState(false);
  const [height, setHeight] = useState(128);
  const action = preview ? "Edit Markdown" : "Preview";
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <Label>Content</Label>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-pressed={preview}
          onClick={() => setPreview(!preview)}
        >
          {preview ? <Code2 aria-hidden /> : <Eye aria-hidden />}
          <span>{action}</span>
        </Button>
      </div>
      <div
        className="min-w-0 overflow-hidden rounded-md border border-input"
        style={{ height }}
      >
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
                  Math.min(320, Math.max(128, editor.getContentHeight())),
                );
              syncHeight();
              editor.onDidContentSizeChange(syncHeight);
              if (!disabled) editor.focus();
            }}
            options={{
              ariaLabel: "Page content",
              readOnly: disabled,
              minimap: { enabled: false },
              lineNumbers: "off",
              lineDecorationsWidth: 12,
              lineNumbersMinChars: 0,
              folding: false,
              glyphMargin: false,
              scrollBeyondLastLine: false,
              wordWrap: "on",
              fontSize: 14,
              lineHeight: 20,
              padding: { top: 8, bottom: 8 },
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
            aria-label="Content preview"
            className="h-full min-w-0 overflow-y-auto px-3 py-2 text-sm wrap-anywhere [&_a]:text-link [&_a]:underline [&_h1]:text-base [&_h1]:font-medium [&_h2]:font-medium [&_ol]:list-decimal [&_ol]:pl-4 [&_p]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-3 [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-4"
          >
            <ReactMarkdown remarkPlugins={[remarkGfm]}>
              {value.trim() || "Nothing to preview yet."}
            </ReactMarkdown>
          </section>
        )}
      </div>
      {error && (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
    </div>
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
