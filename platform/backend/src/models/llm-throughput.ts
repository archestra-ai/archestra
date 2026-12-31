import { randomUUID } from "node:crypto";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import db, { schema, type Transaction } from "@/database";
import { PreparedQuery } from "@/database/prepared-query";
import { observeLimitCheck } from "@/observability/metrics/limit";
import type { Limit, LimitEntityType } from "@/types/limit";
import {
  readBucket,
  refundableCharge,
  type ThroughputBucket,
} from "@/utils/throughput-bucket";
import CacheEntryModel from "./cache-entry";
import {
  limitEntitiesCondition,
  limitEntityParameters,
} from "./limit-entity-scope";

/** Once-only accounting receipt; only request-count capacity is reserved. */
export type ThroughputReceipt = {
  id: string;
  expiresAt: number;
  subscription?: boolean;
  limits: Array<{
    id: string;
    token: boolean;
    generation: string;
    released: number;
    amount: number;
    money?: boolean;
    epoch?: string;
    periodEnd?: number;
  }>;
};

type ThroughputAdmission =
  | { reservation: ThroughputReceipt | null }
  | {
      denied: {
        entityType: LimitEntityType;
        limitType: string;
        oversized: boolean;
        retryAfter: number | null;
        /** The rule's cap: dollars for token_cost, otherwise tokens or requests. */
        limitValue: number;
        /** Usage counted against the cap, in the same unit. */
        usage: number;
      };
    };

/** What a batch's admission added to one period request quota. */
export type BatchQuotaCharge = {
  limitId: string;
  amount: number;
  epoch?: string;
  periodEnd?: number;
};

/** Shared leaky buckets, capacity one minute's allowance; no request queue. */
class LlmThroughputModel {
  static async admit(params: {
    entities: Array<{ entityType: LimitEntityType; entityId: string }>;
    model: string;
    modelAliases?: string[];
    subscription?: boolean;
    /** These entities' rules, already read fresh by this request. */
    rules?: Limit[];
  }): Promise<ThroughputAdmission> {
    const rules =
      params.rules ?? (await LlmThroughputModel.findRules(params.entities));
    if (
      !rules.some((rule) =>
        matchesModel(rule, params.model, params.modelAliases),
      )
    )
      return { reservation: null };
    const observations: Array<{
      rule: Limit;
      exceeded: boolean;
      usage: number;
    }> = [];
    const result = await CacheEntryModel.withLocks<ThroughputAdmission>(
      rules.map((rule) => `llm-throughput:${rule.id}`),
      async (entries, tx) => {
        // Re-read after acquiring locks shared with edits: a queued admission
        // must not use an old cap. Rules created concurrently apply next call.
        const current = await LlmThroughputModel.findRules(params.entities, tx);
        const ids = new Set(rules.map((rule) => rule.id));
        const matching = current.filter(
          (rule) =>
            ids.has(rule.id) &&
            matchesModel(rule, params.model, params.modelAliases),
        );
        if (!matching.length) return { reservation: null };
        const now = await entries.now();
        const counters = await Promise.all(
          matching.map(async (rule) =>
            readBucket({
              raw: await entries.get(counterKey(rule)),
              now,
              capacity: rule.limitValue,
              ...period(rule),
            }),
          ),
        );
        const denials = matching.flatMap((rule, index) => {
          const money = rule.limitType === "token_cost";
          if (money && params.subscription) return [];
          const actualOnly = money || isToken(rule);
          const amount = actualOnly ? 0 : 1;
          const shortage = counters[index].count + amount - rule.limitValue;
          const exceeded = actualOnly ? shortage >= 0 : shortage > 0;
          observations.push({ rule, exceeded, usage: counters[index].count });
          if (!exceeded || rule.behavior === "soft") return [];
          return [
            {
              entityType: rule.entityType,
              limitType: rule.limitType,
              oversized: false,
              limitValue: rule.limitValue,
              usage: counters[index].count,
              retryAfter: counters[index].periodEnd
                ? Math.max(
                    1,
                    Math.ceil((counters[index].periodEnd - now) / 1000),
                  )
                : Math.max(1, Math.ceil((shortage * 60) / rule.limitValue)),
            },
          ];
        });
        if (denials.length) {
          // Persist elapsed drain (and one-time legacy conversion), never a
          // charge. Otherwise a denied legacy counter would restart its drain
          // clock on every retry and make Retry-After misleading.
          for (const [index, rule] of matching.entries()) {
            await entries.set(counterKey(rule), encodeBucket(counters[index]));
          }
          // Waiting must satisfy every applicable cap, not only the first one.
          const denied =
            denials.find((item) => item.limitType === "token_cost") ??
            denials.reduce((a, b) =>
              (a.retryAfter ?? 0) >= (b.retryAfter ?? 0) ? a : b,
            );
          return { denied };
        }
        const reservation: ThroughputReceipt = {
          id: randomUUID(),
          expiresAt: now + RECEIPT_TTL_MS,
          subscription: params.subscription ?? false,
          limits: matching.map((rule, index) => ({
            id: rule.id,
            token: isToken(rule),
            money: rule.limitType === "token_cost",
            epoch: counters[index].epoch,
            periodEnd: counters[index].periodEnd,
            generation: counters[index].generation,
            released: counters[index].released,
            amount: rule.limitType === "token_cost" || isToken(rule) ? 0 : 1,
          })),
        };
        for (const [index, rule] of matching.entries()) {
          counters[index].count += reservation.limits[index].amount;
          await entries.set(counterKey(rule), encodeBucket(counters[index]));
        }
        await entries.set(
          receiptKey(reservation.id),
          JSON.stringify({
            value: reservation,
            expires: reservation.expiresAt,
          }),
        );
        if (reservation.limits.some((rule) => rule.money))
          await entries.set(
            receiptKey(`${reservation.id}:spend`),
            JSON.stringify({
              value: reservation,
              expires: reservation.expiresAt,
            }),
          );
        return { reservation };
      },
    );
    for (const { rule, exceeded, usage } of observations)
      observeLimitCheck(rule, exceeded, false, usage);
    return result;
  }

  static async reconcile(params: {
    reservation: ThroughputReceipt;
    tokens: number;
    cancelBeforeSend?: boolean;
    billingMode?: "metered" | "subscription";
    /** Actual billed dollars, never an estimate or a token reservation. */
    spend?: number;
  }): Promise<void> {
    if (!Number.isSafeInteger(params.tokens) || params.tokens < 0)
      throw new Error("Invalid actual token usage");
    if (
      params.spend !== undefined &&
      (!Number.isFinite(params.spend) ||
        params.spend < 0 ||
        params.spend > Number.MAX_SAFE_INTEGER)
    )
      throw new Error("Invalid actual spend");
    await CacheEntryModel.withLocks(
      params.reservation.limits.map((rule) => `llm-throughput:${rule.id}`),
      async (entries, tx) => {
        const receipts = await entries.take([
          receiptKey(
            `${params.reservation.id}${params.spend !== undefined ? ":spend" : ""}`,
          ),
          ...(params.cancelBeforeSend
            ? [receiptKey(`${params.reservation.id}:spend`)]
            : []),
        ]);
        if (!receipts.length) return;
        const stored: ThroughputReceipt = JSON.parse(receipts[0].value).value;
        const now = await entries.now();
        // Legacy receipts cannot refund a bucket from the new accounting model.
        if (!stored.expiresAt || now >= stored.expiresAt) return;
        const rules = await tx
          .select()
          .from(schema.limitsTable)
          .where(
            inArray(
              schema.limitsTable.id,
              stored.limits.map((rule) => rule.id),
            ),
          );
        for (const receipt of stored.limits.filter((rule) =>
          params.spend !== undefined
            ? rule.money &&
              (params.billingMode ??
                (stored.subscription ? "subscription" : "metered")) !==
                "subscription"
            : !rule.money && (rule.token || params.cancelBeforeSend),
        )) {
          const rule = rules.find((rule) => rule.id === receipt.id);
          if (!rule) continue;
          const key = counterKey(rule);
          const counter = readBucket({
            raw: await entries.get(key),
            now,
            capacity: rule.limitValue,
            ...period(rule),
          });
          // Actual tokens belong to the interval active when reported. Spend
          // and unsent request refunds retain their original-period contract.
          if (
            !receipt.token &&
            (receipt.epoch !== counter.epoch ||
              (receipt.periodEnd !== undefined &&
                (now >= receipt.periodEnd ||
                  receipt.generation !== counter.generation)))
          )
            continue;
          if (receipt.token && params.cancelBeforeSend) continue;
          const delta = params.spend ?? (receipt.token ? params.tokens : -1);
          if (delta < 0) {
            const refund = Math.min(
              -delta,
              counter.periodEnd !== undefined
                ? Math.min(counter.count, receipt.amount)
                : refundableCharge({
                    bucket: counter,
                    ...receipt,
                  }),
            );
            counter.count -= refund;
            counter.released += refund;
          } else {
            // Keep reported usage above the cap as debt. Concurrent calls can
            // finish after the allowance is exhausted; no tokens are forecast.
            if (delta > Number.MAX_SAFE_INTEGER - counter.count)
              throw new Error("Shared quota counter overflow");
            counter.count += delta;
          }
          if (
            !Number.isFinite(counter.count) ||
            counter.count > Number.MAX_SAFE_INTEGER
          )
            throw new Error("Shared quota counter overflow");
          await entries.set(key, encodeBucket(counter));
        }
      },
    );
  }

  /**
   * Admit a provider batch against period request and token quotas, charging
   * every item's request up front. A batch outlives a receipt and holds many
   * requests, so it is charged directly and the caller keeps the charge.
   *
   * Per-minute rules are not consulted: the provider paces batch work over
   * hours, which a one-minute window cannot describe.
   *
   * `afterCharge` runs in the charging transaction, so the caller's own record
   * of the batch commits with the charge or not at all.
   */
  static async chargeBatchAdmission<T>(params: {
    entities: Array<{ entityType: LimitEntityType; entityId: string }>;
    requestsByModel: Record<string, number>;
    afterCharge: (tx: Transaction) => Promise<T>;
  }): Promise<
    | { denied: Extract<ThroughputAdmission, { denied: unknown }>["denied"] }
    | { charges: BatchQuotaCharge[]; result: T }
  > {
    const rules = (await LlmThroughputModel.findRules(params.entities)).filter(
      isBatchRule,
    );
    return CacheEntryModel.withLocks(
      rules.map((rule) => `llm-throughput:${rule.id}`),
      async (entries, tx) => {
        const ids = new Set(rules.map((rule) => rule.id));
        const current = (
          await LlmThroughputModel.findRules(params.entities, tx)
        ).filter((rule) => ids.has(rule.id) && isBatchRule(rule));
        const now = await entries.now();
        const charges: BatchQuotaCharge[] = [];
        for (const rule of current) {
          const requests = Object.entries(params.requestsByModel)
            .filter(([model]) => matchesModel(rule, model))
            .reduce((sum, [, count]) => sum + count, 0);
          if (!requests) continue;
          const counter = readBucket({
            raw: await entries.get(counterKey(rule)),
            now,
            capacity: rule.limitValue,
            ...period(rule),
          });
          // Tokens are charged as reported, never forecast: a token quota
          // refuses new work only once it is already spent.
          const amount = isToken(rule) ? 0 : requests;
          const shortage = counter.count + amount - rule.limitValue;
          const exceeded = isToken(rule) ? shortage >= 0 : shortage > 0;
          observeLimitCheck(rule, exceeded, false, counter.count);
          if (exceeded && rule.behavior !== "soft")
            return {
              denied: {
                entityType: rule.entityType,
                limitType: rule.limitType,
                oversized: amount > rule.limitValue,
                limitValue: rule.limitValue,
                usage: counter.count,
                retryAfter: counter.periodEnd
                  ? Math.max(1, Math.ceil((counter.periodEnd - now) / 1000))
                  : null,
              },
            };
          if (!amount) continue;
          counter.count += amount;
          if (counter.count > Number.MAX_SAFE_INTEGER)
            throw new Error("Shared quota counter overflow");
          charges.push({
            limitId: rule.id,
            amount,
            epoch: counter.epoch,
            periodEnd: counter.periodEnd,
          });
          await entries.set(counterKey(rule), encodeBucket(counter));
        }
        return { charges, result: await params.afterCharge(tx) };
      },
    );
  }

  /**
   * Give back a batch's request charge when the provider never accepted the
   * batch. A charge whose quota period has since ended is already gone.
   */
  static async refundBatchAdmission(params: {
    charges: BatchQuotaCharge[];
    afterRefund: (tx: Transaction) => Promise<void>;
  }): Promise<void> {
    await CacheEntryModel.withLocks(
      params.charges.map((charge) => `llm-throughput:${charge.limitId}`),
      async (entries, tx) => {
        const now = await entries.now();
        const rules = params.charges.length
          ? await tx
              .select()
              .from(schema.limitsTable)
              .where(
                inArray(
                  schema.limitsTable.id,
                  params.charges.map((charge) => charge.limitId),
                ),
              )
          : [];
        for (const charge of params.charges) {
          const rule = rules.find((item) => item.id === charge.limitId);
          if (!rule || !isBatchRule(rule)) continue;
          const counter = readBucket({
            raw: await entries.get(counterKey(rule)),
            now,
            capacity: rule.limitValue,
            ...period(rule),
          });
          if (
            counter.epoch !== charge.epoch ||
            counter.periodEnd !== charge.periodEnd
          )
            continue;
          const refund = Math.min(counter.count, charge.amount);
          counter.count -= refund;
          counter.released += refund;
          await entries.set(counterKey(rule), encodeBucket(counter));
        }
        await params.afterRefund(tx);
      },
    );
  }

  /**
   * Charge the tokens a finished batch reported to period token quotas, in the
   * period active now. Requests the provider processed beyond those admitted
   * at creation (an input in the caller's own storage can grow after it was
   * counted) are charged to request quotas the same way. `claim` runs first in the same transaction and decides
   * whether this call is the one that settles the batch, so a repeated
   * settlement charges nothing.
   */
  static async chargeBatchTokens(params: {
    entities: Array<{ entityType: LimitEntityType; entityId: string }>;
    tokensByModel: Record<string, number>;
    unadmittedRequestsByModel?: Record<string, number>;
    claim: (tx: Transaction) => Promise<boolean>;
  }): Promise<boolean> {
    const requestsByModel = params.unadmittedRequestsByModel ?? {};
    for (const count of [
      ...Object.values(params.tokensByModel),
      ...Object.values(requestsByModel),
    ])
      if (!Number.isSafeInteger(count) || count < 0)
        throw new Error("Invalid actual batch usage");
    const rules = (await LlmThroughputModel.findRules(params.entities)).filter(
      isBatchRule,
    );
    return CacheEntryModel.withLocks(
      rules.map((rule) => `llm-throughput:${rule.id}`),
      async (entries, tx) => {
        if (!(await params.claim(tx))) return false;
        const ids = new Set(rules.map((rule) => rule.id));
        const current = (
          await LlmThroughputModel.findRules(params.entities, tx)
        ).filter((rule) => ids.has(rule.id) && isBatchRule(rule));
        const now = await entries.now();
        for (const rule of current) {
          const tokens = Object.entries(
            isToken(rule) ? params.tokensByModel : requestsByModel,
          )
            .filter(([model]) => matchesModel(rule, model))
            .reduce((sum, [, count]) => sum + count, 0);
          if (!tokens) continue;
          const counter = readBucket({
            raw: await entries.get(counterKey(rule)),
            now,
            capacity: rule.limitValue,
            ...period(rule),
          });
          // Usage above the cap is kept as debt, as for synchronous calls.
          if (tokens > Number.MAX_SAFE_INTEGER - counter.count)
            throw new Error("Shared quota counter overflow");
          counter.count += tokens;
          await entries.set(counterKey(rule), encodeBucket(counter));
        }
        return true;
      },
    );
  }

  /** Called under the same scoped lock as admission, inside the edit transaction. */
  static async reconfigure(params: {
    entries: CacheEntryModel;
    limit: Limit;
  }): Promise<void> {
    if (!isSharedRule(params.limit)) return;
    const key = counterKey(params.limit);
    const raw = await params.entries.get(key);
    if (!raw) return;
    const counter = readBucket({
      raw,
      now: await params.entries.now(),
      capacity: params.limit.limitValue,
      ...period(params.limit),
    });
    await params.entries.set(key, encodeBucket(counter));
  }

  /** Called while holding each rule's admission/reporting lock. */
  static async deleteCounters(entries: CacheEntryModel, rules: Limit[]) {
    await entries.take(rules.map(counterKey));
  }

  static async usage(limits: Limit[]) {
    const rules = limits.filter(isSharedRule);
    if (!rules.length)
      return new Map<string, { currentUsage: number; resetsAt: string }>();
    const clock = await db.execute<{ now: string }>(
      sql`SELECT extract(epoch FROM clock_timestamp()) * 1000 AS now`,
    );
    const now = Number(clock.rows[0].now);
    const rows = await CacheEntryModel.getMany(
      rules.map((rule) => counterKey(rule)),
    );
    const counters = new Map(rows.map((row) => [row.key, row.value]));
    return new Map(
      rules.map((rule) => {
        const counter = readBucket({
          raw: counters.get(counterKey(rule)),
          now,
          capacity: rule.limitValue,
          ...period(rule),
        });
        return [
          rule.id,
          {
            currentUsage: counter.count,
            // Wire name retained: projected full recovery without new calls,
            // not a configured reset or a wall-clock boundary.
            resetsAt: new Date(
              counter.periodEnd ??
                counter.updatedAt + (counter.count * 60000) / counter.rate,
            ).toISOString(),
          },
        ];
      }),
    );
  }

  /** Catch-all endpoints have no trustworthy inference/usage adapter. */
  static async hasRules(): Promise<boolean> {
    const rows = await db
      .select({ id: schema.limitsTable.id })
      .from(schema.limitsTable)
      .where(sharedRuleCondition())
      .limit(1);
    return rows.length > 0;
  }

  static async deleteExpired(): Promise<void> {
    // The periodic reaper drains bounded batches without blocking admission.
    await db.execute(sql`
      WITH expired AS (
        SELECT key FROM keyv_cache
        WHERE key LIKE 'keyv:llm-throughput-%'
          AND (value::jsonb ->> 'expires')::numeric <= extract(epoch FROM clock_timestamp()) * 1000
        ORDER BY key LIMIT 1000 FOR UPDATE SKIP LOCKED
      )
      DELETE FROM keyv_cache USING expired WHERE keyv_cache.key = expired.key
    `);
  }

  private static async findRules(
    entities: Array<{ entityType: LimitEntityType; entityId: string }>,
    connection: Transaction | typeof db = db,
  ) {
    if (!entities.length) return [];
    if (connection === db) {
      const parameters = limitEntityParameters({});
      for (const { entityType, entityId } of entities)
        parameters[entityType].push(entityId);
      return LlmThroughputModel.rulesByEntities.get().execute(parameters);
    }
    return connection
      .select()
      .from(schema.limitsTable)
      .where(
        and(
          sharedRuleCondition(),
          or(
            ...entities.map((entity) =>
              and(
                eq(schema.limitsTable.entityType, entity.entityType),
                eq(schema.limitsTable.entityId, entity.entityId),
              ),
            ),
          ),
        ),
      )
      .orderBy(schema.limitsTable.id);
  }

  private static readonly rulesByEntities = new PreparedQuery((database) =>
    database
      .select()
      .from(schema.limitsTable)
      .where(and(sharedRuleCondition(), limitEntitiesCondition()))
      .orderBy(schema.limitsTable.id)
      .prepare("archestra_throughput_rules_by_entities"),
  );
}

export default LlmThroughputModel;

const THROUGHPUT_TYPES = [
  "requests",
  "tokens",
  "requests_per_minute",
  "tokens_per_minute",
] as const;
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
function matchesModel(rule: Limit, model: string, modelAliases?: string[]) {
  return (
    !rule.model?.length ||
    rule.model.includes(model) ||
    !!modelAliases?.some((alias) => rule.model?.includes(alias))
  );
}
function counterKey(rule: Limit) {
  // Unshipped forecast counters are not actual usage. A separate token-only
  // namespace invalidates them once, without touching request/spend counters.
  return `keyv:llm-throughput-counter-${isToken(rule) ? "actual-tokens-v1-" : ""}${rule.id}`;
}
function receiptKey(id: string) {
  // Old forecast receipts must never alter actual usage after this revision.
  return `keyv:llm-throughput-receipt-actual-v1-${id}`;
}
function encodeBucket(value: ThroughputBucket) {
  const expires =
    value.periodEnd ?? value.updatedAt + (value.count * 60000) / value.rate + 1;
  if (!Number.isFinite(expires) || expires > 8640000000000000)
    throw new Error("Shared quota recovery time overflow");
  return JSON.stringify({
    value,
    expires,
  });
}
function isToken(rule: Limit) {
  return rule.limitType === "tokens" || rule.limitType === "tokens_per_minute";
}
/** Period request and token quotas: the throughput rules a batch is held to. */
function isBatchRule(rule: Limit) {
  return (
    (rule.limitType === "requests" || rule.limitType === "tokens") &&
    // A rule with no interval is a one-minute bucket.
    !!rule.cleanupInterval &&
    rule.cleanupInterval !== "minute"
  );
}
function isSharedRule(rule: Limit) {
  return (
    THROUGHPUT_TYPES.some((type) => type === rule.limitType) ||
    (rule.limitType === "token_cost" && rule.cleanupInterval === "minute")
  );
}
/** Rules that {@link LlmThroughputModel.admit} enforces. */
export function throughputRuleCondition() {
  return sharedRuleCondition();
}

function sharedRuleCondition() {
  return or(
    inArray(schema.limitsTable.limitType, THROUGHPUT_TYPES),
    and(
      eq(schema.limitsTable.limitType, "token_cost"),
      eq(schema.limitsTable.cleanupInterval, "minute"),
    ),
  );
}
function period(rule: Limit) {
  return {
    interval: rule.cleanupInterval,
    // Legacy minute buckets have no epoch until their first interval edit.
    epoch: rule.lastCleanup?.toISOString(),
    // New rolling periods start at creation until the first interval reset.
    anchor: (rule.lastCleanup ?? rule.createdAt).getTime(),
  };
}
