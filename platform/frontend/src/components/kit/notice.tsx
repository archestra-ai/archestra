import { cva } from "class-variance-authority";
import {
  CircleAlert,
  CircleCheck,
  Info,
  type LucideIcon,
  TriangleAlert,
} from "lucide-react";
import type * as React from "react";

import { cn } from "@/lib/utils/tailwind";

/**
 * The kit's one inline notice: a slim strip that tells the user something
 * about the surface it sits on — a key to store safely, a connection that
 * needs signing in again. Its look is the app's inline notice for now.
 *
 * The notice lays itself out; call sites pass content, never layout or
 * colour. The tone picks the colours and the default icon; `icon` swaps the
 * icon for a more specific one. `title` is an optional medium line over the
 * body. `action` holds the kit `Button`s (`size="sm"`) that act on the
 * notice: on the right, centred against the text, or under the text when the
 * strip is too narrow to keep it readable. Never put an action in the body.
 *
 * Text is 12px. Spacing stays on the scale: 4, 8, 12px.
 */
const noticeVariants = cva(
  "flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border px-3 py-2 text-xs",
  {
    variants: {
      tone: {
        info: "border-info/30 bg-info-bg text-info",
        warning:
          "border-warning-icon/40 bg-warning-bg text-warning **:data-[slot=notice-icon]:text-warning-icon",
        error:
          "border-danger-icon/30 bg-danger-bg text-danger **:data-[slot=notice-icon]:text-danger-icon",
        success: "border-success/30 bg-success-bg text-success",
      },
    },
  },
);

type NoticeTone = "info" | "warning" | "error" | "success";

const TONE_ICON: Record<NoticeTone, LucideIcon> = {
  info: Info,
  warning: TriangleAlert,
  error: CircleAlert,
  success: CircleCheck,
};

type NoticeProps = Omit<React.ComponentProps<"div">, "title" | "children"> & {
  tone: NoticeTone;
  /** Replaces the tone's icon, e.g. a key for a credential to reconnect. */
  icon?: React.ReactNode;
  /** A short medium line over the body. */
  title?: React.ReactNode;
  /** The explanation. A link inside the prose is fine; a button is not. */
  children?: React.ReactNode;
  /** The kit `Button`s that act on this notice. */
  action?: React.ReactNode;
};

function Notice({
  tone,
  icon,
  title,
  children,
  action,
  className,
  ...props
}: NoticeProps) {
  const ToneIcon = TONE_ICON[tone];
  const hasAction = action !== undefined && action !== null && action !== false;

  return (
    <div
      // Problems interrupt; information waits its turn.
      role={tone === "error" || tone === "warning" ? "alert" : "status"}
      data-kit
      data-slot="notice"
      data-tone={tone}
      className={cn(noticeVariants({ tone }), className)}
      {...props}
    >
      <div
        className={cn(
          // With actions beside it, wide enough to keep a title readable
          // before the actions give way and wrap under it.
          "flex min-w-0 items-center gap-x-2",
          hasAction ? "flex-[1_1_16rem]" : "flex-1",
        )}
      >
        <span
          data-kit
          data-slot="notice-icon"
          // A 16px column for a 14px icon, so text and actions that wrap
          // under it line up on the scale (16 + 8 = 24px in). On a phone the
          // icon gives its column to the text; the tone already says what
          // kind of notice it is.
          className="flex w-4 shrink-0 items-center justify-center max-sm:hidden [&>svg]:size-3.5 [&>svg]:shrink-0"
        >
          {icon ?? <ToneIcon aria-hidden />}
        </span>
        <div className="flex min-w-0 flex-1 flex-col">
          {title && <div className="font-medium">{title}</div>}
          {children && (
            <div data-kit data-slot="notice-body" className="min-w-0">
              {children}
            </div>
          )}
        </div>
      </div>
      {hasAction && (
        <div
          data-kit
          data-slot="notice-action"
          // An action that renders nothing leaves no gap.
          className="flex min-w-0 flex-[0_1_auto] flex-wrap items-center gap-2 empty:hidden sm:pl-6"
        >
          {action}
        </div>
      )}
    </div>
  );
}

export { Notice, type NoticeProps, type NoticeTone };
