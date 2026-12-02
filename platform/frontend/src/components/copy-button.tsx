"use client";

import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { copyToClipboard } from "@/lib/clipboard";

export function CopyButton({
  text,
  className,
  size = 14,
  behavior = "checkmark",
  buttonSize = "icon-xs",
  iconClassName,
  copiedIconClassName,
}: {
  text: string;
  className?: string;
  size?: number;
  behavior?: "checkmark" | "text";
  buttonSize?: "icon" | "icon-sm" | "icon-xs";
  iconClassName?: string;
  copiedIconClassName?: string;
}) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const scheduleReset = () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setStatus("idle");
      timerRef.current = null;
    }, 2000);
  };

  const handleCopy = async () => {
    try {
      await copyToClipboard(text);
      setStatus("copied");
      copyStatusAnnouncer.announce("Copied");
      scheduleReset();
    } catch (err) {
      console.error("Failed to copy:", err);
      setStatus("failed");
      copyStatusAnnouncer.announce("Copy failed");
      scheduleReset();
    }
  };

  const showCheckmark = behavior === "checkmark" && status === "copied";
  const showFailure = status === "failed";
  const srLabel = showCheckmark
    ? "Copied!"
    : behavior === "checkmark" && showFailure
      ? "Copy failed"
      : "Copy to clipboard";
  const button = (
    <Button
      type="button"
      variant="ghost"
      size={buttonSize}
      data-copied={status === "copied" ? "" : undefined}
      data-failed={showFailure ? "" : undefined}
      className={`hover:bg-background/50 ${className ?? ""}`}
      onClick={handleCopy}
    >
      {showCheckmark ? (
        <Check
          aria-hidden="true"
          size={size}
          className={copiedIconClassName ?? "text-green-500"}
        />
      ) : (
        <Copy
          aria-hidden="true"
          size={size}
          className={showFailure ? "text-destructive" : iconClassName}
        />
      )}
      <span className="sr-only">{srLabel}</span>
    </Button>
  );

  if (behavior === "text") {
    return (
      <>
        {button}
        {status !== "idle" ? (
          <span className="ml-1 text-xs">
            {status === "copied" ? "Copied!" : "Copy failed"}
          </span>
        ) : null}
      </>
    );
  }

  return button;
}

// === Internal helpers ===

/**
 * Shared polite live region outside buttons (whose children are presentational
 * in the accessibility tree). Appends `\u00A0` when repeating the previous
 * message so VoiceOver announces consecutive copies instead of skipping them.
 */
class CopyStatusAnnouncer {
  private region: HTMLSpanElement | null = null;
  private lastMessage = "";
  private clearTimer: ReturnType<typeof setTimeout> | null = null;

  announce(baseMessage: string) {
    if (typeof document === "undefined") return;
    const region = this.ensureRegion();
    if (this.clearTimer) clearTimeout(this.clearTimer);

    let message = baseMessage;
    if (message === this.lastMessage) {
      message += "\u00A0";
    }
    this.lastMessage = message;

    region.textContent = "";
    requestAnimationFrame(() => {
      if (region.isConnected) {
        region.textContent = message;
      }
    });
    this.clearTimer = setTimeout(() => {
      region.textContent = "";
      this.clearTimer = null;
    }, 2000);
  }

  private ensureRegion(): HTMLSpanElement {
    if (this.region?.isConnected) return this.region;
    const el = document.createElement("span");
    el.setAttribute("role", "status");
    el.className = "sr-only";
    document.body.append(el);
    this.region = el;
    return el;
  }
}

const copyStatusAnnouncer = new CopyStatusAnnouncer();
