"use client";

// Pieces the Connect page, the approval pages and the setup dialogs share:
// text buttons, the copy state, the command block.

import { Check, Copy } from "lucide-react";
import {
  type ComponentProps,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { copyToClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils/tailwind";

/** A quiet underlined button, for links within a line of muted text. */
export function TextButton({
  className,
  ...props
}: ComponentProps<typeof UnstyledButton>) {
  return (
    <UnstyledButton
      type="button"
      className={cn(
        "rounded-sm underline decoration-muted-foreground/40 underline-offset-4 hover:text-foreground hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        className,
      )}
      {...props}
    />
  );
}

/**
 * Several versions of one spot, stacked in the same place with only one
 * shown: the largest sets the size, so switching between them moves nothing
 * around it.
 */
export function OneOf({
  shown,
  inline,
  className,
  children,
}: {
  shown: number;
  /** Inside a button or text: spans instead of divs. */
  inline?: boolean;
  className?: string;
  children: ReactNode[];
}) {
  const Tag = inline ? "span" : "div";
  return (
    <Tag className={cn("grid grid-cols-[minmax(0,1fr)]", className)}>
      {children.map((child, index) => (
        <Tag
          // oxlint-disable-next-line react/no-array-index-key -- fixed set of versions
          key={index}
          aria-hidden={index !== shown}
          inert={index !== shown}
          className={cn(
            "min-w-0 [grid-area:1/1]",
            // Opacity also hides descendants during their visibility transitions.
            index !== shown && "invisible opacity-0",
          )}
        >
          {child}
        </Tag>
      ))}
    </Tag>
  );
}

/** Copies text with a brief "Copied" on the button, or a toast on failure. */
export function useCopy() {
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<number | undefined>(undefined);
  // The reset must not outlive the component: one firing after unmount sets
  // state on a tree that is gone (in tests, after the DOM is torn down).
  useEffect(() => () => window.clearTimeout(resetTimer.current), []);
  const copy = async (text: string) => {
    try {
      await copyToClipboard(text);
    } catch {
      toast.error("Could not copy. Select the prompt and copy it manually.");
      return false;
    }
    setCopied(true);
    window.clearTimeout(resetTimer.current);
    resetTimer.current = window.setTimeout(() => setCopied(false), 1800);
    return true;
  };
  return { copied, copy };
}

/**
 * The installer command on two lines after a dim prompt, in the page's own
 * colours. Copy takes the text exactly as shown.
 */
export function ScriptBlock({
  command,
  copied,
  disabled,
  onCopy,
  onSelectionCopy,
  className,
}: {
  command: string;
  copied: boolean;
  disabled: boolean;
  onCopy: () => void;
  /** The command text was selected and copied by hand. */
  onSelectionCopy?: () => void;
  /** Size and placement only; the look stays the same everywhere. */
  className?: string;
}) {
  return (
    <div
      className={cn(
        "relative mt-2 rounded-2xl border bg-background shadow-sm",
        className,
      )}
    >
      <Button
        size="xs"
        variant="ghost"
        onClick={onCopy}
        disabled={disabled}
        className="absolute top-2.5 right-2.5 text-muted-foreground"
      >
        {copied ? <Check /> : <Copy />}
        {copied ? "Copied" : "Copy"}
      </Button>
      <pre
        onCopy={onSelectionCopy}
        className="overflow-x-auto py-4 pr-24 pl-5 font-mono text-sm leading-relaxed"
      >
        <span className="text-muted-foreground select-none">$ </span>
        {command}
      </pre>
    </div>
  );
}

/**
 * Where a setup card's download box and command box sit. An invisible
 * command box under them sets the height: as tall as the command, wrapped at
 * this width, so switching between the two, or a command arriving, moves
 * nothing.
 */
export function SetupActionArea({
  sizingCommand,
  children,
}: {
  sizingCommand: string;
  children: React.ReactNode;
}) {
  return (
    // minmax(0, 1fr): the column follows the card's width, not the command's
    // longest line, which scrolls inside its box on a narrow window.
    <div className="@container mt-2 grid grid-cols-[minmax(0,1fr)]">
      <div aria-hidden data-sizer className="invisible min-w-0 [grid-area:1/1]">
        <ScriptBlock
          command={sizingCommand}
          copied={false}
          disabled
          onCopy={() => {}}
          className="mt-0 pb-1.5 [&_pre]:pr-5 [&_pre]:[scrollbar-width:thin]"
        />
      </div>
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] [grid-area:1/1]">
        {children}
      </div>
    </div>
  );
}

/**
 * The download box: the command box's surface, filling the action area.
 * `wide` is for a long text beside two controls: the controls go under the
 * text until the box has room for all three in one line. `compact`: the box
 * is as tall as its text and its standard-size button, with the same inset
 * above, below and right of the button, for a box that no command box keeps
 * the size of.
 */
export function SetupActionRow({
  wide,
  compact,
  children,
}: {
  wide?: boolean;
  compact?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-3 rounded-2xl border bg-background py-3 pr-2 pl-5 shadow-sm [&>button]:w-full",
        !compact && "min-h-20",
        wide
          ? "pr-5 @3xl:flex-nowrap @3xl:pr-2 [&>a]:w-full @3xl:[&>a]:w-auto @3xl:[&>button]:w-auto"
          : "@sm:flex-nowrap @sm:[&>button]:w-auto",
        wide && (compact ? "@3xl:py-2" : "@3xl:py-0"),
        !wide && (compact ? "@sm:py-2" : "@sm:py-0"),
      )}
    >
      {children}
    </div>
  );
}
