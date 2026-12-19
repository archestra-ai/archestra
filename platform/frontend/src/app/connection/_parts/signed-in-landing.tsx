"use client";

// Where a sign-in ends. The person approves on the Connect page, the browser
// takes the approval to the app on their computer, and the app sends the
// browser straight back here (`/connection?signIn=approved` or `=denied`).
// This page then shows the computer that signed in while it connects its
// agents. The tab that approved remembers which computer it was, for the
// page it comes back to: the address names none, so a link cannot make the
// page claim a computer that never asked.

import { Check, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ApprovedComputer } from "./sign-in-approval";

/** What the app on the computer sends the browser back with. */
export type SignInLanding = "approved" | "denied";

export function signInLandingOf(value: string | null): SignInLanding | null {
  return value === "approved" || value === "denied" ? value : null;
}

/** Kept by the tab that approved, for the page the app sends it back to. */
export function rememberApprovedComputer(computer: ApprovedComputer): void {
  try {
    sessionStorage.setItem(APPROVED_COMPUTER_KEY, JSON.stringify(computer));
  } catch {
    // The page then names no computer.
  }
}

/** The computer this tab approved, if it remembers one. */
export function approvedComputer(): ApprovedComputer | null {
  try {
    const stored = sessionStorage.getItem(APPROVED_COMPUTER_KEY);
    if (!stored) return null;
    const value: unknown = JSON.parse(stored);
    if (typeof value !== "object" || value === null) return null;
    const { name, platform } = value as Record<string, unknown>;
    return {
      name: typeof name === "string" && name ? name : null,
      platform:
        platform === "macos" || platform === "linux" || platform === "windows"
          ? platform
          : null,
    };
  } catch {
    return null;
  }
}

export function forgetApprovedComputer(): void {
  try {
    sessionStorage.removeItem(APPROVED_COMPUTER_KEY);
  } catch {
    // Nothing was kept.
  }
}

/**
 * The top of the Connect page when a sign-in just ended here: the computer
 * is signed in, and its agents appear below as the app connects them.
 */
export function SignedInNotice({
  computer,
  appName,
  onDismiss,
}: {
  computer: ApprovedComputer;
  appName: string;
  onDismiss: () => void;
}) {
  return (
    <section
      aria-labelledby="signed-in-title"
      className="flex items-start gap-4 rounded-2xl border bg-card p-6 shadow-xs md:p-8"
    >
      <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
        <Check aria-hidden className="size-5" />
      </span>
      <div className="min-w-0 flex-1">
        <h2
          id="signed-in-title"
          className="text-2xl font-semibold break-words md:text-3xl"
        >
          {`${computer.name ?? "Your computer"} is connected to ${appName}`}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Its agents appear below as they connect.
        </p>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="shrink-0"
        onClick={onDismiss}
        aria-label="Dismiss"
      >
        <X />
      </Button>
    </section>
  );
}

const APPROVED_COMPUTER_KEY = "connect:approved-computer";
