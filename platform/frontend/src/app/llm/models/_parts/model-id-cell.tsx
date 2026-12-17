import {
  isOpenRouterLatestAlias,
  providerRequiresPerUserCredential,
} from "@archestra/shared";
import {
  CircleFadingArrowUp,
  Fingerprint,
  type LucideIcon,
  Sparkles,
  Star,
  UserRound,
  UserRoundCheck,
  Users,
} from "lucide-react";
import type { ReactNode } from "react";
import Image from "@/components/image";
import { LabelTags } from "@/components/label-tags";
import { PROVIDER_CONFIG } from "@/components/llm-provider-api-key-form";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import type { ModelWithApiKeys } from "@/lib/llm-models.query";
import { cn } from "@/lib/utils/tailwind";
import { displayNameAddsToModelId } from "../models-page-utils";
import { ModelSourceIcon } from "./model-source-cell";

/**
 * The model on one line: provider icon, model ID, small markers (best, free,
 * embedding, limited to teams or people) whose meaning is in their tooltips,
 * and the display name when it says more than the ID. The name wraps below
 * the ID only when the column is too narrow for both.
 */
export function ModelIdCell({
  model,
  showSourceIcon,
}: {
  model: ModelWithApiKeys;
  /** The Source column is hidden, so the source folds in here as an icon. */
  showSourceIcon: boolean;
}) {
  const { modelId, provider, description, teams, users } = model;
  // The provider icon sits inline before the model ID (as the knowledge
  // connectors table does) rather than in its own column.
  const config = PROVIDER_CONFIG[provider];
  const perUser =
    providerRequiresPerUserCredential(provider) &&
    // A model linked to a shared key (an organization GitHub App key) is not
    // per-user.
    !model.apiKeys.some((key) => key.scope !== "personal");
  const markers = [
    model.isBest && (
      <ModelMarker
        key="best"
        icon={Star}
        label="Best model for this provider"
        className="text-purple-600 dark:text-purple-400 [&_svg]:fill-current"
      />
    ),
    model.isFree && (
      <ModelMarker
        key="free"
        icon={Sparkles}
        label="Free model"
        className="text-green-600 dark:text-green-400"
      />
    ),
    isOpenRouterLatestAlias(provider, modelId) && (
      <ModelMarker
        key="latest"
        icon={CircleFadingArrowUp}
        label="Latest alias: always the newest model in this family"
      />
    ),
    perUser && (
      <ModelMarker
        key="per-user"
        icon={UserRound}
        label="Per-user: each member runs it on their own connected account"
      />
    ),
    model.embeddingDimensions !== null && (
      <ModelMarker key="embedding" icon={Fingerprint} label="Embedding model" />
    ),
    teams.length > 0 && (
      <ModelMarker
        key="teams"
        icon={Users}
        label={`Limited to ${teams.length === 1 ? "1 team" : `${teams.length} teams`}: ${teams.map((team) => team.name).join(", ")}`}
      >
        {teams.length}
      </ModelMarker>
    ),
    users.length > 0 && (
      <ModelMarker
        key="users"
        icon={UserRoundCheck}
        label={`Limited to ${users.length === 1 ? "1 person" : `${users.length} people`}: ${users.map((user) => user.name).join(", ")}`}
      >
        {users.length}
      </ModelMarker>
    ),
    showSourceIcon && (
      <ModelSourceIcon
        key="source"
        apiKeys={model.apiKeys}
        discoveredViaLlmProxy={model.discoveredViaLlmProxy}
      />
    ),
    model.labels.length > 0 && <LabelTags key="labels" labels={model.labels} />,
  ].filter(Boolean);
  return (
    <div className="flex min-w-0 items-center gap-2">
      {config && (
        <Image
          src={config.icon}
          alt={config.name}
          width={20}
          height={20}
          className="shrink-0 rounded dark:invert"
        />
      )}
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
        {/* The markers flow inline after the ID, so a wrapped ID carries
            them on its last line instead of leaving them on a line alone. */}
        <span className="min-w-0 text-sm [overflow-wrap:anywhere]">
          <span className="font-mono">{modelId}</span>
          {markers.length > 0 && (
            <span className="ml-1.5 inline-flex items-center gap-1.5 align-middle">
              {markers}
            </span>
          )}
        </span>
        {description && displayNameAddsToModelId(modelId, description) && (
          <span className="min-w-0 text-xs text-muted-foreground">
            {description}
          </span>
        )}
      </div>
    </div>
  );
}

/** A small inline icon whose meaning is its tooltip and accessible name. */
function ModelMarker({
  icon: Icon,
  label,
  className,
  children,
}: {
  icon: LucideIcon;
  label: string;
  className?: string;
  /** A short count shown beside the icon. */
  children?: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <UnstyledButton
          aria-label={label}
          className={cn(
            "inline-flex shrink-0 cursor-default items-center gap-0.5 rounded-sm text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            className,
          )}
        >
          <Icon className="h-3.5 w-3.5" aria-hidden />
          {children !== undefined && (
            <span className="text-xs tabular-nums">{children}</span>
          )}
        </UnstyledButton>
      </TooltipTrigger>
      <TooltipContent className="max-w-72">
        <p>{label}</p>
      </TooltipContent>
    </Tooltip>
  );
}
