"use client";

import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import Link from "@/components/link";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils/tailwind";

/**
 * The header of a record's page. It is the same while the record is being
 * created and once it exists: a breadcrumb, the name as the heading, a row of
 * chips, and the page's actions. The name is edited where it is read, so a
 * record has one page, not a view page and an edit page.
 */
export function PageHeader({
  crumbs,
  current,
  title,
  error,
  chips,
  actions,
}: {
  /** The trail above this page, each linking to its page. */
  crumbs: { label: string; href: string }[];
  /** This page's own crumb: "New virtual key", or the saved name. */
  current: string;
  /** Usually a `TitleInput`. */
  title: ReactNode;
  /** Shown under the heading when the name cannot be saved. */
  error?: string | null;
  /** `Chip`s and `ChipButton`s that say and set the record's main facts. */
  chips?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="pt-8">
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <nav aria-label="Breadcrumb">
            <ol className="flex h-7 min-w-0 items-center gap-1.5 text-sm">
              {crumbs.map((crumb) => (
                <li
                  key={crumb.href}
                  className="flex shrink-0 items-center gap-1.5"
                >
                  <Link
                    href={crumb.href}
                    className="text-muted-foreground transition-colors hover:text-foreground"
                  >
                    {crumb.label}
                  </Link>
                  <ChevronRight
                    aria-hidden
                    className="size-3.5 text-muted-foreground/60"
                  />
                </li>
              ))}
              <li aria-current="page" className="min-w-0 truncate">
                {current}
              </li>
            </ol>
          </nav>
          <h1 className="mt-4">{title}</h1>
          {error && (
            <p role="alert" className="mt-1 text-[13px] text-destructive">
              {error}
            </p>
          )}
        </div>
        {actions && (
          <div className="flex shrink-0 items-center gap-2">{actions}</div>
        )}
      </div>
      {chips && (
        <div className="mt-3 flex flex-wrap items-center gap-2">{chips}</div>
      )}
    </header>
  );
}

/**
 * The record's name as the page heading, typed into in place. It reads as a
 * heading until it is hovered or focused.
 */
export function TitleInput({
  value,
  onChange,
  placeholder,
  invalid,
  autoFocus,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  invalid?: boolean;
  autoFocus?: boolean;
}) {
  return (
    <Input
      aria-label="Name"
      aria-invalid={invalid || undefined}
      value={value}
      placeholder={placeholder}
      autoFocus={autoFocus}
      onChange={(event) => onChange(event.target.value)}
      className={cn(
        "-ml-2 h-10 w-[calc(100%+1rem)] border-transparent bg-transparent px-2 text-2xl font-semibold tracking-tight shadow-none md:text-2xl dark:bg-transparent",
        "placeholder:text-muted-foreground/50 hover:border-border",
      )}
    />
  );
}
