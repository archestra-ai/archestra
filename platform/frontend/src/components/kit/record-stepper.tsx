"use client";

import { ArrowDown, ArrowUp } from "lucide-react";
import { useEffect, useRef } from "react";

import { Button } from "@/components/kit/button";
import { Tooltip } from "@/components/kit/tooltip";
import Link from "@/components/link";
import { useRouter } from "@/lib/navigation";

/**
 * Steps through the list a record was opened from, like Linear's "1 / 7 ↓ ↑"
 * at the right of the top row (`PageBar` actions). ↓ opens the next record,
 * ↑ the previous one; J and K do the same from the keyboard, unless you are
 * typing. At either end its arrow is disabled.
 *
 * Use it where people work through a list one record at a time (reviewing,
 * triage). A page that is opened on its own doesn't need it.
 */
export function RecordStepper({
  position,
  total,
  previousHref,
  nextHref,
  onNavigate,
}: {
  /** This record's place in the list, from 1. */
  position: number;
  total: number;
  previousHref?: string | null;
  nextHref?: string | null;
  /** How J and K navigate; the router by default. */
  onNavigate?: (href: string) => void;
}) {
  const router = useRouter();
  const go = useRef<(href: string) => void>(() => {});
  go.current = onNavigate ?? ((href) => router.push(href));

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isTyping(event.target)) return;
      const key = event.key.toLowerCase();
      const href =
        key === "j" ? nextHref : key === "k" ? previousHref : undefined;
      if (!href) return;
      event.preventDefault();
      go.current(href);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [nextHref, previousHref]);

  return (
    <div className="flex items-center gap-1">
      <span className="px-2 text-sm font-medium text-foreground">
        {position} / {total}
      </span>
      <Step href={nextHref} label="Next" shortcut="J" icon={<ArrowDown />} />
      <Step
        href={previousHref}
        label="Previous"
        shortcut="K"
        icon={<ArrowUp />}
      />
    </div>
  );
}

function Step({
  href,
  label,
  shortcut,
  icon,
}: {
  href?: string | null;
  label: string;
  shortcut: string;
  icon: React.ReactNode;
}) {
  if (!href)
    return (
      <Button
        type="button"
        variant="ghost"
        icon
        aria-label={label}
        aria-disabled
        className="text-muted-foreground"
      >
        {icon}
      </Button>
    );
  return (
    <Tooltip content={`${label} (${shortcut})`}>
      <Button
        asChild
        variant="ghost"
        icon
        aria-label={label}
        aria-keyshortcuts={shortcut}
        className="text-muted-foreground"
      >
        <Link href={href}>{icon}</Link>
      </Button>
    </Tooltip>
  );
}

/** Text fields, rich text and open pickers keep J and K as letters. */
function isTyping(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLSelectElement) return true;
  if (target instanceof HTMLInputElement)
    return !["checkbox", "radio", "button", "submit"].includes(target.type);
  return !!target.closest(
    "[role=dialog],[role=listbox],[role=menu],[cmdk-root]",
  );
}
