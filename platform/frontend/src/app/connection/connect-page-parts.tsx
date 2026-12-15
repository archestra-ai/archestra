"use client";

// Connect page pieces: picker, dialogs, helpers.

import { Check, Copy, History, X } from "lucide-react";
import {
  type ComponentProps,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { copyToClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils/tailwind";
import { ClientIcon } from "./client-icon";
import type { ConnectClient } from "./clients";
import type { ConnectPageData } from "./connect-page-data";

// The markdown renderer is large; only a skill being read needs it.

// === Agent picker: the searchable list behind "Other agents" ===

export function AgentSearch({
  data,
  selectedId,
  lastConnectedId,
  onPick,
  tiled,
  children,
}: {
  data: ConnectPageData;
  selectedId: string;
  /** The agents with their own tile; the list holds the rest. */
  tiled?: ConnectClient[];
  /** The agent the user connected last, marked in the list. */
  lastConnectedId?: string;
  onPick: (id: string) => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const featuredIds = new Set((tiled ?? data.featuredClients).map((c) => c.id));
  // Filter here instead of cmdk so search preserves the picker order.
  const needle = query.trim().toLowerCase();
  const agents = data.clients.filter(
    (c) =>
      !featuredIds.has(c.id) &&
      c.id !== "generic" &&
      `${c.label} ${c.sub}`.toLowerCase().includes(needle),
  );
  if (!data.hasClientOrder)
    agents.sort((a, b) => a.label.localeCompare(b.label));
  const generic = data.clients.find((c) => c.id === "generic");
  const shown = generic ? [...agents, generic] : agents;
  const choose = (id: string) => {
    onPick(id);
    setOpen(false);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(v) => {
        setOpen(v);
        if (!v) setQuery("");
      }}
    >
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent align="start" className="w-80 p-0">
        <Command shouldFilter={false}>
          <CommandInput
            placeholder="Search agents"
            value={query}
            onValueChange={setQuery}
          />
          <CommandList className="max-h-80">
            <CommandEmpty className="px-3 py-4 text-sm text-muted-foreground">
              No agents match.
            </CommandEmpty>
            {shown.map((c) => (
              <CommandItem
                key={c.id}
                value={c.id}
                onSelect={() => choose(c.id)}
                className="gap-2"
              >
                <ClientIcon client={c} size={22} />
                <span className="min-w-0 flex-1 truncate">{c.label}</span>
                {c.id === lastConnectedId && (
                  <History
                    aria-label="Last connected"
                    className="size-3.5 text-muted-foreground"
                  />
                )}
                {c.id === selectedId && <Check className="size-3.5" />}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

export function InfoDialog({
  open,
  onOpenChange,
  title,
  children,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  title: string;
  children: ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader className="px-4">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="sr-only">{title}</DialogDescription>
        </DialogHeader>
        <DialogBody className="text-sm text-muted-foreground">
          {children}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

// === Shared bits: text links, the prompt row ===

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

/** Joins a card under the connect band to the card above it. */
export function Stem() {
  return <div aria-hidden className="mx-auto h-8 w-px bg-foreground/60" />;
}

/**
 * A card under the connect band. Every one has this shape: a title with its
 * Close, a line of text, then what it holds.
 */
export function AfterCard({
  label,
  titleId,
  title,
  badge,
  success = false,
  closeLabel,
  onClose,
  text,
  children,
}: {
  /** Names the card; without it, its title does. */
  label?: string;
  /** The title's id. The keyboard is put on it when the card opens. */
  titleId: string;
  title: string;
  /** A mark before the title. */
  badge?: ReactNode;
  /** The setup succeeded: the card is green. */
  success?: boolean;
  /** Names Close apart from another card's. */
  closeLabel?: string;
  onClose: () => void;
  text: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={label}
      aria-labelledby={label ? undefined : titleId}
      className={cn(
        "grid gap-2 rounded-2xl border bg-card px-6 py-5 shadow-sm",
        success && "border-emerald-600/50 ring-[3px] ring-emerald-600/15",
      )}
    >
      <div className="flex items-center gap-2.5">
        {badge}
        <h2
          id={titleId}
          tabIndex={-1}
          className="text-sm font-semibold outline-none"
        >
          {title}
        </h2>
        <Button
          variant="outline"
          size="xs"
          className="ml-auto"
          aria-label={closeLabel}
          onClick={onClose}
        >
          <X />
          Close
        </Button>
      </div>
      <p className="px-1 text-xs text-muted-foreground">{text}</p>
      {children}
    </section>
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

/** A prompt shown whole, wrapped, so it can be read before copying. */
export function PromptRow({
  text,
  placeholder,
  copied,
  disabled,
  onCopy,
  onSelectionCopy,
  className,
}: {
  /** null shows the placeholder instead. */
  text: string | null;
  placeholder?: string;
  copied: boolean;
  disabled?: boolean;
  onCopy: () => void;
  /** The text was selected and copied by hand. */
  onSelectionCopy?: () => void;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex min-h-16 items-center gap-3 rounded-2xl border bg-background py-2 pr-2 pl-5 shadow-sm",
        className,
      )}
    >
      <code
        onCopy={onSelectionCopy}
        className={cn(
          "min-w-0 flex-1 font-mono text-sm leading-relaxed [overflow-wrap:anywhere]",
          !text && "font-sans text-muted-foreground",
        )}
      >
        {text ?? placeholder}
      </code>
      <Button
        size="lg"
        onClick={onCopy}
        disabled={!text || disabled}
        className="h-12 shrink-0 rounded-xl px-6"
      >
        {copied ? <Check /> : <Copy />}
        {copied ? "Copied" : "Copy prompt"}
      </Button>
    </div>
  );
}

// === Helpers ===

export function nameOf(client: ConnectClient) {
  return client.id === "generic" ? "your agent" : client.label;
}

/** nameOf, to start a sentence: "Your agent", "Cursor". */
export function sentenceNameOf(client: ConnectClient) {
  const name = nameOf(client);
  return name.charAt(0).toUpperCase() + name.slice(1);
}

export function plural(n: number, word: string) {
  return n === 1 ? word : `${word}s`;
}

export function fmt(n: number) {
  return n.toLocaleString("en-US");
}

/** A token estimate, rounded so it doesn't read as exact: "~3.2K tokens". */
export function approxTokens(n: number) {
  if (n === 0) return "~0 tokens";
  if (n < 1000) return `~${Math.max(100, Math.round(n / 100) * 100)} tokens`;
  const k = n / 1000;
  return `~${k < 100 ? k.toFixed(1).replace(/\.0$/, "") : fmt(Math.round(k))}K tokens`;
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

/**
 * The size of a command box that stands in for a compact
 * {@link SetupActionRow}: one line of command, as tall as the row, with its
 * Copy button in the middle of its height. The switch between the two moves
 * nothing.
 */
export const COMPACT_SCRIPT_BLOCK =
  "flex min-h-13.5 items-center [&_pre]:flex-1 [&_pre]:py-3.5 [&>button]:top-1/2 [&>button]:-translate-y-1/2";

/** Keep the instructions and platform control aligned across setup modes. */
export function SetupNextSteps({
  children,
  platformControl,
}: {
  children: ReactNode;
  platformControl?: ReactNode;
}) {
  return (
    <div className="@container mt-4 px-1 text-xs text-muted-foreground">
      <div className="grid gap-x-8 gap-y-2 @xl:grid-cols-[minmax(0,1fr)_auto]">
        <div>
          <p className="font-semibold text-foreground">When it finishes</p>
          {children}
        </div>
        {platformControl ?? (
          <span aria-hidden className="invisible hidden self-start @xl:block">
            Use the macOS / Linux command
          </span>
        )}
      </div>
    </div>
  );
}
