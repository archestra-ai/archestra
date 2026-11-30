import {
  Clock,
  Fingerprint,
  Github,
  Layers,
  Sparkles,
  Star,
  User,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";

/**
 * Marks a model from a per-user provider (e.g. GitHub Copilot): the same model
 * is available to everyone, but each member runs it on their own connected
 * account, so there's no single shared key behind it.
 */
export function PerUserModelBadge() {
  return (
    <Badge variant="ghost" size="xs" className="text-muted-foreground bg-muted">
      <User />
      per-user
    </Badge>
  );
}

/**
 * Shown on a per-user provider model (e.g. GitHub Copilot) the viewer hasn't
 * connected yet: the model is selectable, but using it prompts them to link
 * their own account first.
 */
export function ConnectAccountBadge() {
  return (
    <Badge
      variant="ghost"
      size="xs"
      className="text-amber-700 dark:text-amber-400 bg-amber-100 dark:bg-amber-950"
    >
      <Github />
      connect your account
    </Badge>
  );
}

export function FreeModelBadge() {
  return (
    <Badge
      variant="ghost"
      size="xs"
      className="text-green-700 dark:text-green-400 bg-green-100 dark:bg-green-950"
    >
      <Sparkles />
      free
    </Badge>
  );
}

/** Marks a model a model pool serves, so requests for it fail over. */
export function PooledModelBadge() {
  return (
    <Badge variant="ghost" size="xs" className="text-muted-foreground bg-muted">
      <Layers />
      pooled
    </Badge>
  );
}

export function LatestModelBadge() {
  return (
    <Badge variant="ghost" size="xs" className="text-muted-foreground bg-muted">
      latest
    </Badge>
  );
}

/**
 * Marks an older-generation model that is still selectable but superseded by a
 * newer generation from the same provider.
 */
export function OldModelBadge() {
  return (
    <Badge variant="ghost" size="xs" className="text-muted-foreground bg-muted">
      <Clock />
      old
    </Badge>
  );
}

export function UnknownCapabilitiesBadge() {
  return (
    <Badge variant="ghost" size="xs" className="text-muted-foreground bg-muted">
      capabilities unknown
    </Badge>
  );
}

/**
 * Marks a model recorded as not supporting tool calling (an explicit false,
 * not merely unknown): agents' tools never fire on it, which the picker
 * should say up front rather than leaving the row unmarked. Worded as the
 * negation of the capability icon's "Supports tool calling" tooltip.
 */
export function NoToolsBadge() {
  return (
    <Badge variant="ghost" size="xs" className="text-muted-foreground bg-muted">
      Tool calling not supported
    </Badge>
  );
}

/**
 * Marks a model the sync judged a poor fit for agent work. Phrased as advice
 * rather than a verdict on the model: the only evidence today is parameter
 * count, which is a weak predictor of agentic skill, so the copy stops short of
 * calling the model bad. Muted rather than amber for the same reason — this is
 * a suggestion to pick something else, not an error.
 *
 * There is deliberately no positive counterpart: `recommendedForAgents` is
 * `true` by default, so it cannot distinguish "known good" from "no evidence".
 */
export function NotRecommendedForAgentsBadge() {
  return (
    <Badge variant="ghost" size="xs" className="text-muted-foreground bg-muted">
      Limited for complex tasks
    </Badge>
  );
}

export function BestModelBadge() {
  return (
    <Badge
      variant="ghost"
      size="xs"
      className="text-purple-700 dark:text-purple-400 bg-purple-100 dark:bg-purple-950"
    >
      <Star />
      best
    </Badge>
  );
}

export function EmbeddingModelBadge() {
  return (
    <Badge
      variant="ghost"
      size="xs"
      className="text-cyan-700 dark:text-cyan-400 bg-cyan-100 dark:bg-cyan-950"
    >
      <Fingerprint />
      embedding
    </Badge>
  );
}

export function PriceSourceBadge({ source }: { source: string }) {
  if (source === "custom") {
    return (
      <Badge
        variant="ghost"
        size="xs"
        className="text-blue-700 dark:text-blue-400 bg-blue-100 dark:bg-blue-950"
      >
        custom
      </Badge>
    );
  }
  if (source === "default") {
    return (
      <Badge
        variant="ghost"
        size="xs"
        className="text-muted-foreground bg-muted"
      >
        default
      </Badge>
    );
  }
  return null;
}
