"use client";

import { BookOpen } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/kit/button";
import { Notice } from "@/components/kit/notice";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { RowListItem } from "@/components/kit/row-list";
import { Switch } from "@/components/kit/switch";
import { Tooltip } from "@/components/kit/tooltip";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { cn } from "@/lib/utils/tailwind";

/**
 * A workspace settings page: the page bar (its title, or a back pill to the
 * page above), then the centred column.
 */
export function SettingsFrame({
  title,
  back,
  actions,
  children,
}: {
  title?: string;
  back?: { label: string; href: string };
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title={title} back={back} actions={actions} />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>{children}</div>
    </div>
  );
}

/** The page bar's link to the docs, as an icon with its name on hover. */
export function DocsButton({
  href,
  label,
}: {
  href: string | null;
  label: string;
}) {
  if (!href) return null;
  return (
    <Tooltip content={label}>
      <Button variant="ghost" icon asChild>
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`${label} (opens in new tab)`}
        >
          <BookOpen />
        </a>
      </Button>
    </Tooltip>
  );
}

/** Whether the reader may change organization settings; null while unknown. */
export function useCanEditOrgSettings(): boolean | null {
  const { data, isPending } = useHasPermissions({
    organizationSettings: ["update"],
  });
  return isPending ? null : data === true;
}

/** Said once at the top of a settings page the reader can only look at. */
export function ReadOnlyNotice() {
  return (
    <Notice tone="info">Your role can't change organization settings.</Notice>
  );
}

/**
 * A setting that is on or off, as a row of a `RowList`: its name, one grey
 * line on what it does, and the switch.
 */
export function SwitchRow({
  title,
  description,
  checked,
  onCheckedChange,
  disabled,
}: {
  title: string;
  description?: ReactNode;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <RowListItem
      title={title}
      description={
        description && <span className="whitespace-normal">{description}</span>
      }
      trailing={
        <Switch
          aria-label={title}
          checked={checked}
          onCheckedChange={onCheckedChange}
          disabled={disabled}
        />
      }
    />
  );
}

/**
 * Edits laid over saved values: only what was changed is kept, so a refetch
 * updates every other field. `changed` lists the keys that now differ.
 */
export function useSettingsDraft<T extends object>(
  saved: T,
  same: (key: keyof T, a: unknown, b: unknown) => boolean = (_, a, b) =>
    Object.is(a, b),
) {
  const [edits, setEdits] = useState<Partial<T>>({});
  const draft = { ...saved, ...edits } as T;
  const changed = (Object.keys(edits) as (keyof T)[]).filter(
    (key) => !same(key, edits[key], saved[key]),
  );
  return {
    draft,
    changed,
    set: <K extends keyof T>(key: K, value: T[K]) =>
      setEdits((current) => ({ ...current, [key]: value })),
    update: (patch: Partial<T>) =>
      setEdits((current) => ({ ...current, ...patch })),
    discard: () => setEdits({}),
  };
}
