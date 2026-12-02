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
import type { MouseEvent, ReactNode } from "react";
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
 * spots.
 */
export function EntityBadge({
  kind,
  name,
  href,
  external = false,
  details,
  compact = false,
  className,
}: {
  kind: EntityKind;
  name: string;
  href?: string;
  external?: boolean;
  details?: ReactNode;
  compact?: boolean;
  className?: string;
}) {
  const { label, icon: Icon } = ENTITY_KINDS[kind];
  const content = (
    <>
      <Icon aria-hidden className="shrink-0 text-muted-foreground" />
      {!compact && (
        <span className="shrink-0 font-normal text-muted-foreground">
          {label}
        </span>
      )}
      <span className="min-w-0 truncate">{name}</span>
      {href && (
        <ArrowUpRight aria-hidden className="shrink-0 text-muted-foreground" />
      )}
    </>
  );
  // Shrinks with its row: the name truncates and the arrow stays.
  const badgeClassName = cn("min-w-0 max-w-full shrink", className);
  // The badge often sits inside a clickable row; its own click is its own.
  const keepClick = (event: MouseEvent) => event.stopPropagation();
  const badge = !href ? (
    <Badge
      variant="secondary"
      className={badgeClassName}
      title={compact ? label : undefined}
    >
      {content}
    </Badge>
  ) : external ? (
    <Badge variant="secondary" className={badgeClassName} asChild>
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`${label} ${name} (opens in a new tab)`}
        onClick={keepClick}
      >
        {content}
      </a>
    </Badge>
  ) : (
    <Badge variant="secondary" className={badgeClassName} asChild>
      <Link href={href} aria-label={`${label} ${name}`} onClick={keepClick}>
        {content}
      </Link>
    </Badge>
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
