import type { SupportedProvider } from "@archestra/shared/model-constants";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import logger from "@/logging";
import LlmThroughputModel, {
  type ThroughputReceipt,
} from "@/models/llm-throughput";
import { reportLimitStorageError } from "@/observability/metrics/limit";
import type { Limit, LimitEntityType } from "@/types/limit";
import type { UsageView } from "@/types/llm-provider";

export class ThroughputError extends Error {
  interactionRecorded = false;
  readonly status: 400 | 402 | 429 | 503;
  readonly code: string;
  readonly quota?: {
    entityType: LimitEntityType;
    limitType: string;
    oversized: boolean;
    retryAfter: number | null;
  };
  constructor(params: {
    status: ThroughputError["status"];
    code: string;
    message: string;
    quota?: ThroughputError["quota"];
  }) {
    super(params.message);
    this.status = params.status;
    this.code = params.code;
    this.quota = params.quota;
  }
}

/**
 * The end-user message for a denied quota, in the rule's own unit: dollars for
 * a spend limit, tokens for a token limit, requests for a request limit.
 */
function describeQuotaDenial(denied: {
  entityType: LimitEntityType;
  limitType: string;
  limitValue: number;
  usage: number;
  retryAfter: number | null;
}): string {
  const kind =
    denied.limitType === "token_cost"
      ? "spend"
      : denied.limitType === "tokens" ||
          denied.limitType === "tokens_per_minute"
        ? "token"
        : "request";
  const format = (value: number) => {
    if (kind === "spend") return `$${value.toFixed(2)}`;
    const count = Math.round(value);
    return `${count.toLocaleString()} ${kind}${count === 1 ? "" : "s"}`;
  };
  const scope = denied.entityType.replace(/_/g, " ");
  return [
    `This request was blocked by ${archestraMcpBranding.appName} (not the AI provider): the ${scope}-level ${kind} limit has been reached.`,
    "",
    `Current usage: ${format(denied.usage)}`,
    `Limit: ${format(denied.limitValue)}`,
    ...(denied.retryAfter != null
      ? ["", `Try again in ${formatWait(denied.retryAfter)}.`]
      : []),
  ].join("\n");
}

function formatWait(seconds: number): string {
  const [value, unit] =
    seconds < 120
      ? [seconds, "second"]
      : seconds < 7200
        ? [Math.ceil(seconds / 60), "minute"]
        : [Math.ceil(seconds / 3600), "hour"];
  return `${value} ${unit}${value === 1 ? "" : "s"}`;
}

/** One instance per logical inference, shared by its internal provider retries. */
export class LlmThroughput {
  private reservation: ThroughputReceipt | null = null;
  private admitted = false;
  private attemptSpend: LlmThroughput | undefined;

  constructor(
    private readonly scope: {
      entities: Array<{ entityType: LimitEntityType; entityId: string }>;
      model: string;
      modelAliases?: string[];
      provider?: SupportedProvider;
      subscription?: boolean;
      rules?: Limit[];
      /** Pools meter each selected member separately from logical request/token quotas. */
      attemptSpendRules?: Limit[];
    },
  ) {}

  async admit(_request?: unknown): Promise<void> {
    if (this.admitted) return;
    try {
      const result = await LlmThroughputModel.admit(this.scope);
      if ("denied" in result) {
        const { limitValue: _limit, usage: _usage, ...quota } = result.denied;
        throw new ThroughputError({
          status: result.denied.limitType === "token_cost" ? 402 : 429,
          code:
            result.denied.limitType === "token_cost"
              ? "token_cost_limit_exceeded"
              : "archestra_quota_exceeded",
          message: describeQuotaDenial(result.denied),
          quota,
        });
      }
      this.reservation = result.reservation;
      this.admitted = true;
    } catch (error) {
      if (error instanceof ThroughputError) throw error;
      reportLimitStorageError("admission");
      logger.error({ err: error }, "Unable to admit LLM throughput");
      throw new ThroughputError({
        status: 503,
        code: "archestra_quota_storage_unavailable",
        message:
          "The gateway cannot verify its throughput quota. Try again later.",
      });
    }
  }

  async admitSpendForModel(
    model: string,
    subscription: boolean,
    modelAliases?: string[],
  ): Promise<void> {
    if (!this.scope.attemptSpendRules) return;
    // Failed attempts settle before the next member replaces this receipt.
    // Spend admission reserves no request capacity; internal retries reuse it.
    this.attemptSpend = undefined;
    const attempt = new LlmThroughput({
      ...this.scope,
      model,
      modelAliases,
      subscription,
      rules: this.scope.attemptSpendRules,
      attemptSpendRules: undefined,
    });
    await attempt.admit();
    this.attemptSpend = attempt;
  }

  async settleSpend(
    cost: string | number | null | undefined,
    billingMode?: "metered" | "subscription",
  ): Promise<void> {
    if (this.scope.attemptSpendRules) {
      await this.attemptSpend?.settleSpend(cost, billingMode);
      return;
    }
    if (!this.reservation || cost == null) return;
    try {
      await LlmThroughputModel.reconcile({
        reservation: this.reservation,
        tokens: 0,
        spend: Number(cost),
        billingMode,
      });
    } catch (error) {
      reportLimitStorageError("settlement");
      logger.error({ err: error }, "Unable to settle minute spend");
      throw error;
    }
  }

  async cancelBeforeSend(): Promise<void> {
    await this.attemptSpend?.cancelBeforeSend();
    if (!this.reservation) return;
    try {
      await LlmThroughputModel.reconcile({
        reservation: this.reservation,
        tokens: 0,
        cancelBeforeSend: true,
      });
    } catch (error) {
      logger.error(
        { err: error },
        "Unable to release unsent request allowance",
      );
      reportLimitStorageError("cancellation");
    }
  }

  async reconcile(usage: UsageView | null | undefined): Promise<void> {
    if (!this.reservation || !usage) return;
    // This provider exposes only locally synthesized token metrics.
    if (this.scope.provider === "microsoft-365-copilot") return;
    // Cache reads do not consume token allowance; cache creation is new work.
    // Cache-write 1h is a subset, never an additional charge. Reasoning is a
    // subset of output (adapters fold it in where the provider does not).
    const count = (item: UsageView) => {
      const values = [
        item.inputTokensEstimated ? 0 : item.inputTokens,
        item.outputTokensEstimated ? 0 : item.outputTokens,
        item.cacheWriteTokens ?? 0,
      ];
      if (values.some((value) => !Number.isSafeInteger(value) || value < 0))
        return Number.NaN;
      return values.reduce((sum, value) => sum + value, 0);
    };
    const primary = count(usage);
    const components =
      usage.billingUsage?.components.reduce(
        (sum, item) => sum + count(item),
        0,
      ) ?? 0;
    // Complete iterations replace primary totals already represented in them.
    // For partial reports, count only the known, non-overlapping totals.
    const tokens =
      usage.billingUsage?.status === "complete"
        ? components
        : Math.max(primary, components);
    if (!Number.isSafeInteger(tokens)) return;
    try {
      await LlmThroughputModel.reconcile({
        reservation: this.reservation,
        tokens,
      });
    } catch (error) {
      reportLimitStorageError("settlement");
      logger.error({ err: error }, "Unable to record reported token usage");
      throw new ThroughputError({
        status: 503,
        code: "archestra_quota_storage_unavailable",
        message:
          "The gateway cannot record reported token usage. Try again later.",
      });
    }
  }
}
