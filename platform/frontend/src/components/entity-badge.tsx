"use client";

import {
  ArrowUpRight,
  Bot,
  Building2,
  CalendarClock,
  Cpu,
  EyeOff,
  Github,
  KeyRound,
  type LucideIcon,
  Mail,
  MessagesSquare,
  Send,
  ServerCog,
  Slack,
  SquareKanban,
  User,
  Users,
} from "lucide-react";
import { Slot } from "radix-ui";
import type { ComponentProps, MouseEvent, ReactNode } from "react";
import Link from "@/components/link";
import { Badge } from "@/components/ui/badge";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/ui/hover-card";
import { cn } from "@/lib/utils/tailwind";

/** Every kind of thing an entity badge can name, with its label and icon. */
const ENTITY_KINDS = {
  agent: { label: "Agent", icon: Bot },
  serviceAccount: { label: "Service account", icon: ServerCog },
  person: { label: "Person", icon: User },
  team: { label: "Team", icon: Users },
  organization: { label: "Organization", icon: Building2 },
  oauthClient: { label: "OAuth client", icon: KeyRound },
  system: { label: "System", icon: Cpu },
  githubWorkflow: { label: "GitHub Actions", icon: Github },
  slack: { label: "Slack", icon: Slack },
  msTeams: { label: "Teams", icon: MessagesSquare },
  telegram: { label: "Telegram", icon: Send },
  jira: { label: "Jira", icon: SquareKanban },
  email: { label: "Email", icon: Mail },
  schedule: { label: "Schedule", icon: CalendarClock },
  hiddenAgent: { label: "Agent", icon: EyeOff },
} satisfies Record<string, { label: string; icon: LucideIcon }>;

export type EntityKind = keyof typeof ENTITY_KINDS;

/**
 * One entity, tagged with its kind: the kind's icon and label, then its name.
 * With `href` the whole badge is the link, marked with an arrow; `external`
 * opens it in a new tab. `details` adds a hover card with a little more about
 * the entity. `compact` leaves the kind's label to the tooltip, for tight
 * spots. `plain` drops the chip for a table cell: the icon and name read as
 * text, an internal link shows on hover and only one leaving the app keeps
 * its arrow.
 */
export function EntityBadge({
  kind,
  name,
  href,
  external = false,
  details,
  compact = false,
  plain = false,
  className,
}: {
  kind: EntityKind;
  name: string;
  href?: string;
  external?: boolean;
  details?: ReactNode;
  compact?: boolean;
  plain?: boolean;
  className?: string;
}) {
  const { label, icon: Icon } = ENTITY_KINDS[kind];
  const showLabel = !compact && !plain;
  const content = (
    <>
      <Icon aria-hidden className="shrink-0 text-muted-foreground" />
      {showLabel && (
        <span className="shrink-0 font-normal text-muted-foreground">
          {label}
        </span>
      )}
      <span className="min-w-0 truncate">{name}</span>
      {href && (external || !plain) && (
        <ArrowUpRight aria-hidden className="shrink-0 text-muted-foreground" />
      )}
    </>
  );
  // Shrinks with its row: the name truncates and the arrow stays.
  const badgeClassName = cn("min-w-0 max-w-full shrink", className);
  // The badge often sits inside a clickable row; its own click is its own.
  const keepClick = (event: MouseEvent) => event.stopPropagation();
  const Shell = plain ? PlainEntity : Badge;
  const badge = !href ? (
    <Shell
      variant="secondary"
      className={badgeClassName}
      title={showLabel ? undefined : label}
    >
      {content}
    </Shell>
  ) : external ? (
    <Shell variant="secondary" className={badgeClassName} asChild>
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`${label} ${name} (opens in a new tab)`}
        onClick={keepClick}
      >
        {content}
      </a>
    </Shell>
  ) : (
    <Shell variant="secondary" className={badgeClassName} asChild>
      <Link href={href} aria-label={`${label} ${name}`} onClick={keepClick}>
        {content}
      </Link>
    </Shell>
  );
  if (!details) return badge;
  return (
    <HoverCard openDelay={300} closeDelay={100}>
      <HoverCardTrigger asChild>{badge}</HoverCardTrigger>
      <HoverCardContent
        align="start"
        className="w-72 space-y-2 text-xs"
        pointerEventsNone
      >
        <div className="flex items-center gap-2.5">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-secondary">
            <Icon aria-hidden className="size-4 text-muted-foreground" />
          </span>
          <div className="min-w-0">
            <div className="truncate text-sm font-medium">{name}</div>
            <div className="text-muted-foreground">{label}</div>
          </div>
        </div>
        <div className="text-muted-foreground">{details}</div>
      </HoverCardContent>
    </HoverCard>
  );
}

/** The badge's shape without the chip: inline text, its link shown on hover. */
function PlainEntity({
  asChild = false,
  className,
  variant: _variant,
  ...props
}: ComponentProps<typeof Badge>) {
  const Component = asChild ? Slot.Root : "span";
  return (
    <Component
      className={cn(
        "inline-flex w-fit items-center gap-1.5 whitespace-nowrap text-sm [&>svg]:pointer-events-none [&>svg]:size-3.5 [a&]:underline-offset-4 [a&]:hover:underline",
        className,
      )}
      {...props}
    />
  );
}
