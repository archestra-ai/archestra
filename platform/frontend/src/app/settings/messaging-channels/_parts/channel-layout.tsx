import { BookOpen, Info } from "lucide-react";
import type * as React from "react";
import { Button as KitButton } from "@/components/kit/button";
import { Card as KitCard } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { Notice } from "@/components/kit/notice";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils/tailwind";
import { useChannelVariant } from "./channel-variant.context";
import { ExternalDocsLink } from "./external-docs-link";

/**
 * One titled block of a provider page, after the Setup section that
 * {@link ChannelPage} renders: Bots, Channels, Project bindings. The title,
 * its status badge, the one-line description and the actions on the right
 * look the same on every provider.
 */
export function ChannelSection({
  title,
  badge,
  description,
  actions,
  children,
  "aria-label": ariaLabel,
}: {
  title: React.ReactNode;
  /** A status beside the title, e.g. a {@link StatusBadge}. */
  badge?: React.ReactNode;
  description?: React.ReactNode;
  /** Section-wide controls on the right: buttons, the docs link. */
  actions?: React.ReactNode;
  children?: React.ReactNode;
  "aria-label"?: string;
}) {
  if (useChannelVariant() === "kit") {
    // The kit's section: a 16px heading, its status beside it, the
    // section's controls on the right, then the content's own card.
    return (
      <section aria-label={ariaLabel} className="group/section space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="min-w-0 flex-1 basis-60 space-y-1">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h2 className="text-base leading-6 font-medium text-strong">
                {title}
              </h2>
              {badge}
            </div>
            {description && (
              <div className="text-sm text-muted-foreground">{description}</div>
            )}
          </div>
          {actions && (
            <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
              {actions}
            </div>
          )}
        </div>
        {children}
      </section>
    );
  }
  return (
    <section className="flex flex-col gap-4" aria-label={ariaLabel}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-1 basis-80 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold leading-7">{title}</h2>
            {badge}
          </div>
          {description && (
            <div className="text-sm text-muted-foreground">{description}</div>
          )}
        </div>
        {actions && (
          <div className="flex max-w-full shrink-0 flex-wrap items-center gap-3 sm:min-h-7">
            {actions}
          </div>
        )}
      </div>
      {children}
    </section>
  );
}

/** The "Learn more" link a section puts in its top-right corner. */
export function ChannelDocsLink({ href }: { href: string | null }) {
  const variant = useChannelVariant();
  if (variant === "kit") {
    if (!href) return null;
    return (
      <KitButton variant="ghost" size="sm" asChild>
        <a href={href} target="_blank" rel="noopener noreferrer">
          <BookOpen aria-hidden />
          Learn more
        </a>
      </KitButton>
    );
  }
  return (
    <ExternalDocsLink href={href} className="text-sm">
      Learn more
    </ExternalDocsLink>
  );
}

/**
 * The bordered panel that holds a section's content when it is not a list of
 * setup steps: a form, a bot, a hint card. Same corners, border and padding
 * as a setup step.
 */
export function ChannelPanel({
  className,
  ...props
}: React.ComponentProps<"div">) {
  const variant = useChannelVariant();
  if (variant === "kit") {
    return <KitCard className={cn("shadow-none", className)} {...props} />;
  }
  return (
    <div
      className={cn(
        "rounded-xl border bg-card p-4 text-card-foreground shadow-sm",
        className,
      )}
      {...props}
    />
  );
}

/**
 * The one "nothing here" box on these pages: no providers, a provider turned
 * off on this deployment, no channels yet.
 */
export function ChannelEmptyState({
  title,
  children,
}: {
  title?: React.ReactNode;
  children: React.ReactNode;
}) {
  const variant = useChannelVariant();
  if (variant === "kit") {
    return (
      <Notice tone="info" title={title}>
        {children}
      </Notice>
    );
  }
  return (
    <div className="flex items-start gap-3 rounded-xl border border-dashed bg-muted/30 px-4 py-4 text-sm text-muted-foreground">
      <Info className="mt-0.5 size-4 shrink-0" />
      <div className="flex flex-col gap-1">
        {title && <div className="font-medium text-foreground">{title}</div>}
        <div>{children}</div>
      </div>
    </div>
  );
}

/**
 * The status pill used across these pages: a provider's Active / Not set up,
 * a finished setup, a saved token, an enabled bot.
 */
export function StatusBadge({
  tone,
  className,
  children,
  ...props
}: {
  tone: "success" | "neutral";
} & React.ComponentProps<typeof Badge>) {
  const variant = useChannelVariant();
  if (variant === "kit") {
    // Words only: the kit chip draws its own dot, so the badge's icon goes.
    return (
      <Chip
        tone={tone === "success" ? "success" : "muted"}
        dot={tone === "success" ? true : "hollow"}
        className={className}
      >
        {textOf(children)}
      </Chip>
    );
  }
  return (
    <Badge
      variant="secondary"
      className={cn(
        "font-medium",
        tone === "success" &&
          "bg-green-500/10 text-green-700 dark:text-green-400",
        tone === "neutral" && "text-muted-foreground",
        className,
      )}
      {...props}
    >
      {children}
    </Badge>
  );
}

/**
 * A literal value in running text or a field: an ID, a URL, a command.
 */
export function InlineCode({
  className,
  ...props
}: React.ComponentProps<"code">) {
  return (
    <code
      className={cn(
        "rounded bg-muted px-1.5 py-0.5 font-mono text-xs break-all",
        className,
      )}
      {...props}
    />
  );
}

/** The words of a badge's children, leaving out its icon. */
function textOf(children: React.ReactNode): React.ReactNode {
  const parts = (Array.isArray(children) ? children : [children]).filter(
    (child) => typeof child === "string" || typeof child === "number",
  );
  return parts.length > 0 ? parts.join(" ") : children;
}
