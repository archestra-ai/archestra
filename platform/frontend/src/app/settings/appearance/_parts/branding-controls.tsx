"use client";

import { getThemeItemById, MAX_FAVICON_SIZE_BYTES } from "@archestra/shared";
import { Check, ChevronDown, ChevronUp, Upload, X } from "lucide-react";
import { useRef, useState } from "react";
import { SettingsBlock } from "@/components/settings/settings-block";
import { Button } from "@/components/ui/button";
import { FieldDescription } from "@/components/ui/field-description";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { cn } from "@/lib/utils/tailwind";
import { themes } from "@/themes";
import { readLogoFile } from "./logo-file.utils";

export type LogoField =
  | "logo"
  | "logoDark"
  | "iconLogo"
  | "iconLogoDark"
  | "favicon";

export function BrandingAssets({
  values,
  problems,
  disabled,
  onChange,
  onProblem,
}: {
  values: Record<LogoField, string | null>;
  /**
   * Why the last file chosen for an asset was refused. Kept by the form, not
   * by the tile, so Cancel and a save clear it with the rest of the draft.
   */
  problems: Partial<Record<LogoField, string>>;
  disabled: boolean;
  onChange: (field: LogoField, value: string | null) => void;
  onProblem: (field: LogoField, problem: string | null) => void;
}) {
  return (
    <SettingsBlock
      title={<span id="appearance-assets-label">Logos</span>}
      description={
        <span id="appearance-assets-description">
          Click an asset to upload or replace it. PNG or SVG, up to 2 MB. The
          favicon accepts PNG only, up to {MAX_FAVICON_SIZE_BYTES / 1024} KB.
        </span>
      }
    >
      <fieldset
        aria-labelledby="appearance-assets-label"
        aria-describedby="appearance-assets-description"
        className="grid grid-cols-2 gap-3 sm:grid-cols-5"
      >
        {ASSETS.map((asset) => (
          <AssetTile
            key={asset.field}
            {...asset}
            value={values[asset.field]}
            lightValue={asset.lightField ? values[asset.lightField] : null}
            problem={problems[asset.field]}
            disabled={disabled}
            onChange={(value) => onChange(asset.field, value)}
            onProblem={(problem) => onProblem(asset.field, problem)}
          />
        ))}
      </fieldset>
    </SettingsBlock>
  );
}

export function BrandingPalette({
  value,
  disabled,
  onChange,
}: {
  value: string | null;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const selected = value ?? "caffeine";
  const featuredIds = new Set(
    Array.from(new Set([selected, ...FEATURED_PALETTES])).slice(0, 8),
  );
  const visible = expanded
    ? themes
    : themes.filter((theme) => featuredIds.has(theme.id));
  const selection = themes.find((theme) => theme.id === selected);
  return (
    <SettingsBlock
      title={<span id="appearance-palette-label">Color theme</span>}
      description={
        <span id="appearance-palette-description">
          Choose a palette for your organization. Each swatch shows its actual
          theme colors.
        </span>
      }
    >
      <div className="space-y-3">
        <fieldset
          aria-labelledby="appearance-palette-label"
          aria-describedby="appearance-palette-description"
          className="grid grid-cols-2 gap-2 sm:grid-cols-4"
        >
          {visible.map((theme) => {
            const colors = getThemeItemById(theme.id)?.cssVars.light;
            const active = theme.id === selected;
            return (
              <UnstyledButton
                key={theme.id}
                aria-label={theme.name}
                aria-pressed={active}
                disabled={disabled}
                onClick={() => onChange(theme.id)}
                className={cn(
                  "min-w-0 rounded-md border p-2 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                  active
                    ? "border-primary ring-1 ring-primary"
                    : "border-border",
                )}
              >
                <span
                  aria-hidden="true"
                  className="mb-2 flex h-4 overflow-hidden rounded-sm forced-color-adjust-none"
                >
                  {SWATCH_COLORS.map((key) => (
                    <span
                      key={key}
                      className="flex-1"
                      style={{ backgroundColor: colors?.[key] }}
                    />
                  ))}
                </span>
                <span className="flex min-w-0 items-center justify-between gap-1">
                  <span className="truncate text-xs">{theme.name}</span>
                  {active && (
                    <Check aria-hidden="true" className="size-3 shrink-0" />
                  )}
                </span>
              </UnstyledButton>
            );
          })}
        </fieldset>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">
            {selection?.name}
          </span>
          <Button
            size="xs"
            variant="ghost"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? <ChevronUp /> : <ChevronDown />}
            <span>
              {expanded
                ? "Show fewer palettes"
                : `Browse all ${themes.length} palettes`}
            </span>
          </Button>
        </div>
      </div>
    </SettingsBlock>
  );
}

function AssetTile({
  field,
  title,
  hint,
  dark,
  lightNote,
  value,
  lightValue,
  problem,
  disabled,
  onChange,
  onProblem,
}: {
  field: LogoField;
  title: string;
  hint: string;
  dark?: boolean;
  /** Said under an empty dark tile that shows the light asset instead. */
  lightNote?: string;
  value: string | null;
  /** The light counterpart of a dark asset: dark mode uses it when this is empty. */
  lightValue: string | null;
  problem: string | undefined;
  disabled: boolean;
  onChange: (value: string | null) => void;
  onProblem: (problem: string | null) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const selection = useRef(0);
  const isIconField = field.startsWith("icon") || field === "favicon";
  // What the app really renders for this asset: its own file, else (in dark
  // mode) the custom light one, else the built-in mark.
  const shown = value || lightValue;
  return (
    <div className="min-w-0 space-y-2">
      <Label htmlFor={`appearance-${field}`} className="text-xs">
        {title}
      </Label>
      <FieldDescription id={`appearance-${field}-description`}>
        {hint}
      </FieldDescription>
      {/* The preview has the frame to itself; Upload and Reset sit in a strip
          under it, where they cover nothing. */}
      <div
        className={cn(
          "relative overflow-hidden rounded-md border",
          problem ? "border-destructive" : "border-border",
        )}
      >
        <UnstyledButton
          aria-label={`${value ? "Replace" : "Upload"} ${title}`}
          aria-describedby={`appearance-${field}-description`}
          disabled={disabled}
          onClick={() => input.current?.click()}
          className="group flex w-full flex-col focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50"
        >
          <span
            className={cn(
              "flex h-14 w-full items-center justify-center",
              dark ? "bg-zinc-950" : "bg-white",
            )}
          >
            <img
              src={shown || (isIconField ? "/logo-icon.svg" : "/logo.svg")}
              alt=""
              className={cn(
                "object-contain",
                isIconField ? "size-6" : "max-h-9 max-w-[80%]",
                // The default marks are drawn in near-black.
                !shown && dark && "invert",
              )}
            />
          </span>
          <span
            aria-hidden="true"
            className="flex h-7 w-full items-center gap-1.5 border-t border-border bg-muted/40 px-2 text-xs text-muted-foreground group-hover:text-foreground group-focus-visible:text-foreground"
          >
            <Upload className="size-3 shrink-0" />
            <span className="truncate">{value ? "Replace" : "Upload"}</span>
          </span>
        </UnstyledButton>
        {problem && (
          // Laid over the preview area so a refused file adds no height to the
          // row; clicks pass through to the tile, which opens the file picker.
          <p
            role="alert"
            className="pointer-events-none absolute inset-x-px top-px flex h-14 items-center justify-center rounded-t-[5px] bg-background/90 px-2 text-center text-[11px] font-medium leading-tight text-destructive"
          >
            {problem}
          </p>
        )}
        {value && (
          <Tooltip>
            <TooltipTrigger asChild>
              <UnstyledButton
                aria-label={`Reset ${title}`}
                disabled={disabled}
                onClick={() => {
                  ++selection.current;
                  onChange(null);
                  onProblem(null);
                }}
                className="absolute right-0 bottom-0 flex size-7 items-center justify-center text-muted-foreground hover:text-foreground focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none"
              >
                <X className="size-3" />
              </UnstyledButton>
            </TooltipTrigger>
            <TooltipContent>Reset to default</TooltipContent>
          </Tooltip>
        )}
      </div>
      {!value && lightValue && lightNote && (
        <FieldDescription>{lightNote}</FieldDescription>
      )}
      <Input
        ref={input}
        id={`appearance-${field}`}
        type="file"
        className="hidden"
        accept={field === "favicon" ? "image/png" : "image/png,image/svg+xml"}
        disabled={disabled}
        onChange={async (event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (!file) return;
          const request = ++selection.current;
          const result = await readLogoFile(file, {
            allowSvg: field !== "favicon",
          });
          if (!input.current || request !== selection.current) return;
          if ("problem" in result) {
            onProblem(result.problem);
            return;
          }
          onProblem(null);
          onChange(result.dataUri);
        }}
      />
    </div>
  );
}

const ASSETS: {
  field: LogoField;
  title: string;
  hint: string;
  dark?: boolean;
  /** The asset dark mode falls back to while this one is empty. */
  lightField?: LogoField;
  lightNote?: string;
}[] = [
  { field: "logo", title: "Logo · Light", hint: "200 × 60 px" },
  {
    field: "logoDark",
    title: "Logo · Dark",
    hint: "200 × 60 px",
    dark: true,
    lightField: "logo",
    lightNote: "Dark mode uses the light logo.",
  },
  { field: "iconLogo", title: "Icon · Light", hint: "28 × 28 px" },
  {
    field: "iconLogoDark",
    title: "Icon · Dark",
    hint: "28 × 28 px",
    dark: true,
    lightField: "iconLogo",
    lightNote: "Dark mode uses the light icon.",
  },
  { field: "favicon", title: "Favicon", hint: "32–64 px" },
];
const FEATURED_PALETTES = [
  "caffeine",
  "modern-minimal",
  "claude",
  "mono",
  "nature",
  "tangerine",
  "catppuccin",
  "amber-minimal",
];
const SWATCH_COLORS = [
  "primary",
  "accent",
  "secondary",
  "background",
  "foreground",
];
