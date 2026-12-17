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
