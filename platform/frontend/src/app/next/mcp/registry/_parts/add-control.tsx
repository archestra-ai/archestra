"use client";

import { Check } from "lucide-react";
import { useEffect, useRef } from "react";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { Tooltip } from "@/components/kit/tooltip";
import Link from "@/components/link";
import type { AddProgress } from "./use-add-progress";

/**
 * Install, and what came of it, in one place at the row's end: the row stays
 * where it is while the button turns into "Installed" and the way to the
 * server.
 */
export function AddControl({
  name,
  progress,
  refusal,
  openHref,
  onAdd,
}: {
  name: string;
  progress: AddProgress;
  /** Why it can't be installed; the button then says so on hover. */
  refusal?: string;
  openHref: string;
  onAdd: () => void;
}) {
  const open = useRef<HTMLAnchorElement>(null);
  const before = useRef(progress);
  useEffect(() => {
    // The button that had focus is gone; its place in the row is here now.
    if (
      progress === "added" &&
      before.current !== "added" &&
      document.activeElement === document.body
    )
      open.current?.focus({ preventScroll: true });
    before.current = progress;
  }, [progress]);
  const blocked = progress === "installing" || !!refusal;
  return (
    <div className="flex items-center justify-end gap-2">
      {progress === "added" ? (
        <>
          <Chip tone="success" icon={<Check aria-hidden />}>
            Installed
          </Chip>
          <Button variant="ghost" asChild>
            <Link ref={open} href={openHref} aria-label={`Open ${name}`}>
              Open
            </Link>
          </Button>
        </>
      ) : (
        <Tooltip content={progress === "installing" ? undefined : refusal}>
          <Button
            type="button"
            aria-label={
              progress === "installing"
                ? `Installing ${name}`
                : progress === "failed"
                  ? `Try again to install ${name}`
                  : `Install ${name}`
            }
            aria-disabled={blocked || undefined}
            onClick={blocked ? undefined : onAdd}
          >
            <span>
              {progress === "installing"
                ? "Installing…"
                : progress === "failed"
                  ? "Try again"
                  : "Install"}
            </span>
          </Button>
        </Tooltip>
      )}
    </div>
  );
}
