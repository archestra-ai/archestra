"use client";

import { MAX_FAVICON_SIZE_BYTES } from "@archestra/shared";
import { Upload, X } from "lucide-react";
import { useId, useRef, useState } from "react";
import { Button, PlainButton } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Tooltip } from "@/components/kit/tooltip";
import { formatBytes } from "@/lib/utils/format-bytes";
import { cn } from "@/lib/utils/tailwind";

export type BrandImageField =
  | "logo"
  | "logoDark"
  | "iconLogo"
  | "iconLogoDark"
  | "favicon";

/**
 * The organization's logos, icons and favicon, one tile each: the image on
 * the background it is shown on, click to upload or replace, and a reset to
 * the default. A refused file says why on the tile.
 */
export function BrandImages({
  values,
  disabled,
  onChange,
}: {
  values: Record<BrandImageField, string | null>;
  disabled: boolean;
  onChange: (field: BrandImageField, value: string | null) => void;
}) {
  const hintId = useId();
  return (
    <Card className="space-y-4">
      <fieldset
        aria-label="Logos"
        aria-describedby={hintId}
        className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,128px),1fr))] gap-4"
      >
        {IMAGES.map((image) => (
          <ImageTile
            key={image.field}
            {...image}
            value={values[image.field]}
            disabled={disabled}
            onChange={(value) => onChange(image.field, value)}
          />
        ))}
      </fieldset>
      <p id={hintId} className="text-xs text-muted-foreground">
        PNG or SVG, up to 2 MB. The favicon is PNG only, up to{" "}
        {MAX_FAVICON_SIZE_BYTES / 1024} KB.
      </p>
    </Card>
  );
}

// === Internal helpers

function ImageTile({
  field,
  title,
  size,
  dark,
  value,
  disabled,
  onChange,
}: (typeof IMAGES)[number] & {
  value: string | null;
  disabled: boolean;
  onChange: (value: string | null) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const isIcon = field !== "logo" && field !== "logoDark";
  return (
    <div className="group/image min-w-0 space-y-2">
      <div className="min-w-0">
        <div className="truncate text-sm font-medium text-strong">{title}</div>
        <div className="text-xs text-muted-foreground">{size}</div>
      </div>
      <div className="relative">
        <PlainButton
          aria-label={`${value ? "Replace" : "Upload"} ${title.toLowerCase()}`}
          disabled={disabled}
          onClick={() => input.current?.click()}
          className={cn(
            "flex h-16 w-full items-center justify-center overflow-hidden rounded-md border transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-50",
            error ? "border-danger" : "border-input hover:border-strong",
            // The image on the background it is drawn on, in either mode:
            // the kit's light card and dark page values, fixed.
            dark ? "bg-[#0a0806]" : "bg-[#ffffff]",
          )}
        >
          <img
            src={value || (isIcon ? "/logo-icon.svg" : "/logo.svg")}
            alt=""
            className={cn(
              "object-contain",
              isIcon ? "size-7" : "max-h-10 max-w-[80%]",
              // The default marks are drawn in near-black.
              !value && dark && "invert",
            )}
          />
          <span
            aria-hidden
            className="absolute right-1 bottom-1 rounded bg-card/90 p-1 text-foreground opacity-0 transition-opacity group-hover/image:opacity-100 group-focus-within/image:opacity-100 [@media(hover:none)]:opacity-100"
          >
            <Upload className="size-3" />
          </span>
        </PlainButton>
        {error && (
          // Over the tile, so a refused file adds no height to the row.
          <p
            role="alert"
            className="pointer-events-none absolute inset-px flex items-center justify-center rounded-md bg-card/90 px-2 text-center text-xs text-danger"
          >
            {error}
          </p>
        )}
        {value && (
          <Tooltip content="Reset to default">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              icon
              aria-label={`Reset ${title.toLowerCase()}`}
              disabled={disabled}
              onClick={() => {
                onChange(null);
                setError(null);
              }}
              className="absolute top-1 right-1 bg-card opacity-0 transition-opacity group-hover/image:opacity-100 group-focus-within/image:opacity-100 [@media(hover:none)]:opacity-100"
            >
              <X aria-hidden />
            </Button>
          </Tooltip>
        )}
      </div>
      <input
        ref={input}
        type="file"
        hidden
        aria-label={title}
        tabIndex={-1}
        accept={field === "favicon" ? "image/png" : "image/png,image/svg+xml"}
        disabled={disabled}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (!file) return;
          const problem = fileProblem(field, file);
          setError(problem);
          if (problem) return;
          const reader = new FileReader();
          reader.onload = () => onChange(String(reader.result));
          reader.readAsDataURL(file);
        }}
      />
    </div>
  );
}

/** Why the file can't be used for the field, if it can't. */
function fileProblem(
  field: BrandImageField,
  file: Pick<File, "type" | "size">,
): string | null {
  if (
    file.type !== "image/png" &&
    (field === "favicon" || file.type !== "image/svg+xml")
  ) {
    return field === "favicon" ? "Not a PNG file." : "Not a PNG or SVG file.";
  }
  if (field === "favicon" && file.size > MAX_FAVICON_SIZE_BYTES) {
    return `${formatBytes(file.size)} is too large. Max ${MAX_FAVICON_SIZE_BYTES / 1024} KB.`;
  }
  if (file.size > MAX_IMAGE_BYTES) {
    return `${formatBytes(file.size)} is too large. Max 2 MB.`;
  }
  return null;
}

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

const IMAGES: {
  field: BrandImageField;
  title: string;
  size: string;
  dark?: boolean;
}[] = [
  { field: "logo", title: "Logo", size: "200 × 60 px" },
  { field: "logoDark", title: "Logo, dark", size: "200 × 60 px", dark: true },
  { field: "iconLogo", title: "Icon", size: "28 × 28 px" },
  {
    field: "iconLogoDark",
    title: "Icon, dark",
    size: "28 × 28 px",
    dark: true,
  },
  { field: "favicon", title: "Favicon", size: "32–64 px" },
];
