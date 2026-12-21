"use client";

import { Check, Copy, Eye, EyeOff, RotateCw } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";

import { Button } from "@/components/kit/button";
import { Spinner } from "@/components/kit/skeleton";
import { copyToClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils/tailwind";

/** What to copy: the text, or a function that fetches it (a key's value). */
type CopySource = string | (() => Promise<string | null | undefined>);

/**
 * A ghost icon button that copies text: an endpoint URL, a key, a command.
 * It shows a check for two seconds and says "Copied". `read` can fetch the
 * value first (a secret the page doesn't hold yet); null copies nothing.
 */
function CopyButton({
  read,
  label = "Copy",
  size = "sm",
  className,
}: {
  read: CopySource;
  /** The button's name: "Copy base URL". */
  label?: string;
  size?: "sm" | "md";
  className?: string;
}) {
  const [copied, setCopied] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <Button
      type="button"
      variant="ghost"
      size={size}
      icon
      aria-label={label}
      disabled={busy}
      className={cn("text-muted-foreground", className)}
      onClick={async () => {
        setBusy(true);
        try {
          const text = typeof read === "string" ? read : await read();
          if (!text) return;
          await copyToClipboard(text);
          setCopied(true);
          toast.success("Copied");
        } catch {
          toast.error("Couldn't copy");
        } finally {
          setBusy(false);
        }
      }}
    >
      {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
    </Button>
  );
}

/**
 * Code to read and copy: a command, a request example, a config snippet. A
 * tile-coloured block with a border, 14px mono text that wraps rather than
 * scrolling sideways, and a copy button in its top right corner.
 *
 * `secret` shows a masked form until the eye reveals it; copy always copies
 * the real code. `pending` stands in while the code is being made, and
 * `error` with `onRetry` when making it failed.
 */
function CodeBlock({
  code,
  label,
  secret,
  pending = false,
  error,
  onRetry,
  className,
}: {
  code: string;
  /** Names the block for its copy button: "Copy {label}". */
  label?: string;
  /** The code with its secrets masked, shown until revealed. */
  secret?: { masked: string };
  pending?: boolean;
  error?: string | null;
  onRetry?: () => void;
  className?: string;
}) {
  const [revealed, setRevealed] = React.useState(false);
  const shown = secret && !revealed ? secret.masked : code;
  const ready = !pending && !error;
  return (
    <div
      data-kit
      data-slot="code-block"
      aria-busy={pending || undefined}
      className={cn(
        "relative flex min-h-12 items-start gap-2 rounded-md border bg-muted py-2 pr-2 pl-3",
        className,
      )}
    >
      <div className="min-w-0 flex-1 py-1">
        {pending ? (
          <span className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner />
            Generating…
          </span>
        ) : error ? (
          <span className="text-sm text-destructive">{error}</span>
        ) : (
          <pre className="font-mono text-sm whitespace-pre-wrap text-strong wrap-anywhere">
            <code>{shown}</code>
          </pre>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {error && onRetry && (
          <Button type="button" variant="ghost" size="sm" onClick={onRetry}>
            <RotateCw aria-hidden />
            Retry
          </Button>
        )}
        {ready && secret && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            icon
            className="text-muted-foreground"
            aria-label={revealed ? "Hide secrets" : "Show secrets"}
            aria-pressed={revealed}
            onClick={() => setRevealed((value) => !value)}
          >
            {revealed ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
          </Button>
        )}
        {ready && (
          <CopyButton read={code} label={label ? `Copy ${label}` : "Copy"} />
        )}
      </div>
    </div>
  );
}

export { CodeBlock, CopyButton, type CopySource };
