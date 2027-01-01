import config from "@/config";
import logger from "@/logging";
import { registerProcessLocalCache } from "@/process-local-cache-registry";
import type {
  ProductEventCapture,
  ProductEventName,
  ProductEvents,
} from "@/types";
import { trackBackgroundWork } from "@/utils/background-work";
import { instanceEventProperties, postToPostHog } from "./posthog";
import { telemetryPreference } from "./telemetry-preference";

/**
 * Product events sent to PostHog from the backend: what people create and use,
 * counted on every path (UI, API, Terraform, MCP tools, chat integrations,
 * schedules), not only in the browser.
 *
 * `capture` never waits and never throws: events are buffered and sent in
 * batches of up to 50, at the latest ten seconds after the first one, one
 * request at a time. Sending is best-effort; a batch PostHog does not accept
 * is logged and dropped, never retried, and while PostHog is slow the buffer
 * holds at most 10,000 events and drops the rest, so telemetry cannot slow or
 * fail a request or grow without bound.
 *
 * Properties are identifiers and fixed vocabularies only. Never pass names,
 * prompts, message text or other content.
 *
 * This module sits below the models (the audit log model reports through it),
 * so the organization model registers how the instance id is read.
 */
class ProductAnalytics {
  private buffer: BufferedEvent[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private droppedCount = 0;
  private instanceId: string | null = null;
  private readInstanceId: (() => Promise<string>) | null = null;

  /** Called once by the organization model when it loads. */
  setInstanceIdReader(readInstanceId: () => Promise<string>): void {
    this.readInstanceId = readInstanceId;
  }

  /**
   * Record a product event. `userId` attributes it to the person PostHog
   * already knows from the browser, so it must be a real user's id (see
   * `personUserId`); without one (a service account, a schedule, the system)
   * the event is attributed to the installation, like the instance heartbeat.
   */
  capture<TName extends ProductEventName>(
    event: TName,
    params: { userId?: string | null; properties: ProductEvents[TName] },
  ): void {
    this.captureEvent(
      { event, properties: params.properties } as ProductEventCapture,
      params.userId,
    );
  }

  /** `capture` for a caller that already holds the event and its properties. */
  captureEvent(captured: ProductEventCapture, userId?: string | null): void {
    // The deployment switch is checked here so a deployment with analytics
    // off never buffers. The admin's choice is read when the batch is sent.
    if (!isConfigured()) return;
    if (this.buffer.length >= MAX_BUFFERED_EVENTS) {
      this.droppedCount += 1;
      return;
    }

    this.buffer.push({
      ...captured,
      userId: userId ?? null,
      timestamp: new Date(),
    });

    if (this.buffer.length >= FLUSH_AT_EVENTS) {
      // A send already running takes these with it when it returns.
      if (!this.flushing) trackBackgroundWork(this.flush());
      return;
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        trackBackgroundWork(this.flush());
      }, FLUSH_INTERVAL_MS);
      this.flushTimer.unref();
    }
  }

  /**
   * Send everything buffered, including what arrives while it is sending.
   * Also called on shutdown. One send runs at a time: a call during a send
   * waits for that one.
   */
  flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.flushing ??= this.sendBuffered().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  /** Forget buffered events and the cached instance id (between tests). */
  clear(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.buffer = [];
    this.flushing = null;
    this.droppedCount = 0;
    this.instanceId = null;
  }

  private async sendBuffered(): Promise<void> {
    while (this.buffer.length > 0) {
      await this.send(this.buffer.splice(0, FLUSH_AT_EVENTS));
    }
    if (this.droppedCount > 0) {
      logger.warn(
        { droppedCount: this.droppedCount },
        "Dropped product analytics events: PostHog is too slow to keep up",
      );
      this.droppedCount = 0;
    }
  }

  private async send(events: BufferedEvent[]): Promise<void> {
    if (!isConfigured()) return;

    try {
      // The admin turned telemetry off in the first-run setup dialog.
      if (!(await telemetryPreference.isOptedIn())) return;

      const instanceId = await this.getInstanceId();
      const instanceProperties = instanceEventProperties({
        instanceId,
        appVersion: config.api.version,
      });
      await postToPostHog({
        host: config.analytics.posthog.host,
        path: "/batch/",
        body: {
          api_key: config.analytics.posthog.key,
          batch: events.map((buffered) => ({
            event: buffered.event,
            distinct_id: buffered.userId ?? instanceId,
            timestamp: buffered.timestamp.toISOString(),
            properties: { ...buffered.properties, ...instanceProperties },
          })),
        },
      });
    } catch (error) {
      logger.warn(
        { err: error, eventCount: events.length },
        "Failed to send product analytics events",
      );
    }
  }

  /**
   * The installation's anonymous id, or null when it cannot be read. Error
   * reports about the installation as a whole, rather than one user's
   * request, carry it so that they can be counted per installation.
   */
  async instanceIdOrNull(): Promise<string | null> {
    try {
      return await this.getInstanceId();
    } catch {
      return null;
    }
  }

  private async getInstanceId(): Promise<string> {
    if (this.instanceId) return this.instanceId;
    if (!this.readInstanceId) {
      throw new Error("Product analytics instance id reader is not registered");
    }
    this.instanceId = await this.readInstanceId();
    return this.instanceId;
  }
}

export const productAnalytics = registerProcessLocalCache(
  new ProductAnalytics(),
);

// === Internal helpers ===

type BufferedEvent = ProductEventCapture & {
  userId: string | null;
  timestamp: Date;
};

function isConfigured(): boolean {
  return config.analytics.enabled && Boolean(config.analytics.posthog.key);
}

const FLUSH_INTERVAL_MS = 10_000;
const FLUSH_AT_EVENTS = 50;
const MAX_BUFFERED_EVENTS = 10_000;
