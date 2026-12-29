import type { SupportedProvider } from "@archestra/shared";
import {
  MODEL_POOL_RETRY_DEFAULTS,
  type ModelPoolRetrySettings,
} from "@archestra/shared/model-pool-retries";
import { suggestModelId } from "@/app/llm/model-pools/_parts/model-name";
import type {
  PoolFormMember,
  PoolFormValues,
  usePoolProblem,
} from "@/app/llm/model-pools/_parts/pool-form";
import { hasUnsavedChanges } from "@/components/unsaved-changes-guard-utils";
import type { ModelPool } from "@/lib/model-pools.query";

export type PoolProblem = ReturnType<typeof usePoolProblem>;

// ===== The list =====

export type PoolStatusFilter = "benched" | "healthy";

/** A member that is on and skipped right now after a failure. */
export function isBenched(
  member: { enabled: boolean; benchedUntil: string | null },
  now: number,
): boolean {
  return (
    member.enabled &&
    member.benchedUntil !== null &&
    new Date(member.benchedUntil).getTime() > now
  );
}

export function hasBenchedMember(pool: ModelPool, now: number): boolean {
  return pool.members.some((member) => isBenched(member, now));
}

/** Every member that is on is answering, and at least one is on. */
export function isHealthy(pool: ModelPool, now: number): boolean {
  return (
    pool.members.some((member) => member.enabled) &&
    !hasBenchedMember(pool, now)
  );
}

/** The pools a search and the Provider and Status filters leave. */
export function filterPools({
  pools,
  search,
  provider,
  status,
  now,
}: {
  pools: ModelPool[];
  search: string;
  provider: string | null;
  status: PoolStatusFilter | null;
  now: number;
}): ModelPool[] {
  const term = search.trim().toLowerCase();
  return pools.filter(
    (pool) =>
      (!term || pool.name.toLowerCase().includes(term)) &&
      (!provider ||
        pool.members.some((member) => member.provider === provider)) &&
      (!status ||
        (status === "benched" && hasBenchedMember(pool, now)) ||
        (status === "healthy" && isHealthy(pool, now))),
  );
}

/** The providers a pool's members are on, in member order, once each. */
export function poolProviders(pool: ModelPool): SupportedProvider[] {
  return [
    ...new Set(
      pool.members.map((member) => member.provider as SupportedProvider),
    ),
  ];
}

/** Every provider any pool uses, sorted: the Provider filter's options. */
export function usedProviders(pools: ModelPool[]): SupportedProvider[] {
  return [...new Set(pools.flatMap(poolProviders))].sort();
}

/**
 * The selection after clicking one row's box. A shift-click sets every row
 * from the last clicked one (`anchor`) to this one, as the old table did.
 */
export function selectRows({
  ids,
  selected,
  id,
  on,
  anchor,
  shift,
}: {
  /** The rows that can be selected, in the order shown. */
  ids: string[];
  selected: Record<string, boolean>;
  id: string;
  on: boolean;
  anchor: string | null;
  shift: boolean;
}): Record<string, boolean> {
  const from = anchor === null ? -1 : ids.indexOf(anchor);
  const to = ids.indexOf(id);
  if (!shift || from < 0 || to < 0) return { ...selected, [id]: on };
  const [start, end] = from < to ? [from, to] : [to, from];
  const next = { ...selected };
  for (const each of ids.slice(start, end + 1)) next[each] = on;
  return next;
}

// ===== The record =====

/**
 * The members after the pool's name changes from `oldName` to `newName`:
 * those still on the old name (blank, the name itself, or the id it
 * suggested for their key) follow the new one. Members on a connection this
 * person can't change stay as they are.
 */
export function followRename({
  members,
  oldName,
  newName,
  keyOf,
}: {
  members: PoolFormMember[];
  oldName: string;
  newName: string;
  /** The member's key's provider and synced models; null when not theirs. */
  keyOf: (
    providerApiKeyId: string,
  ) => { provider: string; models: string[] } | null;
}): PoolFormMember[] {
  return members.map((member) => {
    const key = keyOf(member.providerApiKeyId);
    if (!key && member.providerApiKeyId) return member;
    const followed =
      !member.modelId ||
      member.modelId === oldName ||
      (key !== null &&
        member.modelId === suggestModelId(oldName, key.provider, key.models));
    if (!followed) return member;
    return {
      ...member,
      modelId: suggestModelId(newName, key?.provider, key?.models),
    };
  });
}

/** The names of the page's parts whose values differ from the saved pool. */
export function changedSections(
  saved: PoolFormValues,
  draft: PoolFormValues,
): string[] {
  const failover = (values: PoolFormValues) => [
    values.streamTimeoutSeconds,
    values.timeoutSeconds,
    values.cooldownSeconds,
    values.retrySettings ?? null,
    values.members.map((member) => member.retrySettings ?? null),
  ];
  const members = (values: PoolFormValues) =>
    values.members.map((member) => ({
      providerApiKeyId: member.providerApiKeyId,
      modelId: member.modelId.trim(),
      priority: member.priority,
      weight: member.weight,
      enabled: member.enabled,
    }));
  return [
    saved.name.trim() !== draft.name.trim() && "Name",
    (saved.routingStrategy ?? "weighted") !==
      (draft.routingStrategy ?? "weighted") && "Strategy",
    hasUnsavedChanges(members(saved), members(draft)) && "Members",
    hasUnsavedChanges(failover(saved), failover(draft)) && "Failover",
  ].filter((name): name is string => typeof name === "string");
}

/** Why the pool can't be saved, as the save bar says it. */
export function problemText(problem: PoolProblem): string | null {
  switch (problem) {
    case "name":
      return "Name the model the pool serves.";
    case "taken":
      return "This name already has a pool.";
    case "members":
      return "Give every member a provider key and a model.";
    case "numbers":
      return "Use a weight from 1 to 1000.";
    case "repeated":
      return "Two members use the same key and model.";
    case "timing":
      return "Fix the timeouts in Failover.";
    case "retries":
      return "Fix the retries in Failover.";
    default:
      return null;
  }
}

/**
 * The Failover card's line: only what differs from the defaults, in plain
 * words ("2 retries, 60 s cooldown"), or "Default timeouts and retries".
 */
export function failoverSummary(values: PoolFormValues): string {
  const retry = values.retrySettings;
  const parts: string[] = [];
  if (values.streamTimeoutSeconds)
    parts.push(`${values.streamTimeoutSeconds} s stream timeout`);
  if (values.timeoutSeconds) parts.push(`${values.timeoutSeconds} s timeout`);
  if (values.cooldownSeconds)
    parts.push(`${values.cooldownSeconds} s cooldown`);
  if (retry?.numRetries !== undefined) parts.push(retries(retry.numRetries));
  if (retry?.initialDelayMs !== undefined || retry?.maxDelayMs !== undefined)
    parts.push("own retry delays");
  if (retry?.retryPolicy && Object.keys(retry.retryPolicy).length > 0)
    parts.push("retries by error type");
  const overrides = values.members.filter(
    (member) => member.retrySettings != null,
  ).length;
  if (overrides > 0)
    parts.push(
      `${overrides} ${overrides === 1 ? "member" : "members"} with own retries`,
    );
  if (parts.length === 0) return "Default timeouts and retries";
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** "2 retries", the pool's retry count with the default filled in. */
export function retryCount(
  settings: ModelPoolRetrySettings | null | undefined,
) {
  return retries(settings?.numRetries ?? MODEL_POOL_RETRY_DEFAULTS.numRetries);
}

function retries(count: number) {
  return `${count} ${count === 1 ? "retry" : "retries"}`;
}

/** Whole seconds until `until`, 0 once it has passed. */
export function secondsLeft(until: string | null, now: number): number {
  if (!until) return 0;
  return Math.max(0, Math.ceil((new Date(until).getTime() - now) / 1000));
}
