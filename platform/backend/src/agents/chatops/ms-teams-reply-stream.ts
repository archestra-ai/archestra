import type { UIMessageChunk } from "ai";
import logger from "@/logging";
import type { ChatOpsReplyStream, ChatReplyOptions } from "@/types";
import { errorMessage } from "./utils";

type FinalReply = Pick<ChatReplyOptions, "text" | "footer" | "hint">;
type TeamsActivity = Record<string, unknown>;

/** How the stream reaches the conversation; the provider holds it. */
export interface MsTeamsStreamTransport {
  /** Sends an activity; resolves to its id. */
  send(activity: TeamsActivity): Promise<string | undefined>;
  update(activityId: string, activity: TeamsActivity): Promise<void>;
  remove(activityId: string): Promise<void>;
}

/**
 * Shows an agent's answer in Teams while it is written.
 *
 * - `native` (1:1 chats): Teams' streaming API. Teams renders the text as it
 *   grows and shows its own Stop button; a stop turns later updates into
 *   403s, which `onStoppedByUser` turns into a stopped run.
 * - `edit` (channels and group chats, which have no streaming API): one
 *   message edited as the text grows, as a card with a Stop button. In a
 *   channel it takes over the "Thinking..." placeholder.
 *
 * Updates are throttled; the final text always replaces what was streamed.
 */
export function createMsTeamsReplyStream(params: {
  mode: "native" | "edit";
  transport: MsTeamsStreamTransport;
  /** The incoming message's metadata: placeholder id, stream flag. */
  metadata: Record<string, unknown>;
  /** The reply's text, footer included, in parts that fit one message each. */
  composeParts: (reply: FinalReply) => string[];
  /** Posts the reply without streaming (nothing was streamed). */
  sendUnstreamed: (reply: FinalReply) => Promise<void>;
  /** Data the Stop button submits (edit mode). */
  stopData?: Record<string, unknown>;
  onStoppedByUser?: () => Promise<void>;
  intervalMs?: number;
}): ChatOpsReplyStream {
  return new MsTeamsReplyStream(params);
}

class MsTeamsReplyStream implements ChatOpsReplyStream {
  private text = "";
  private shownText = "";
  /** The streamed message: native stream id, or the edited message's id. */
  private messageId: string | undefined;
  private sequence = 1;
  private finished = false;
  /** The person stopped it (native), or streaming is off for this chat. */
  private stopped = false;
  /** Teams ended the native stream (time limit); the message stays editable. */
  private streamClosed = false;
  private lastSentAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sending: Promise<void> = Promise.resolve();

  constructor(
    private readonly deps: Parameters<typeof createMsTeamsReplyStream>[0],
  ) {}

  push(chunk: UIMessageChunk): void {
    if (this.finished || this.stopped) return;
    if (chunk.type !== "text-delta") return;
    this.text += chunk.delta;
    this.scheduleFlush();
  }

  async finish(reply: FinalReply): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    await this.drain();
    if (this.stopped && this.deps.mode === "native" && this.messageId) {
      // The person stopped the answer; what they saw stays as it is.
      return;
    }
    if (!this.messageId) {
      this.deps.metadata.streamActive = false;
      await this.deps.sendUnstreamed(reply);
      return;
    }
    const [first, ...rest] = this.deps.composeParts(reply);
    await this.endMessage(first);
    for (const part of rest) {
      await this.deps.transport.send({ type: "message", text: part });
    }
  }

  async abandon(options: { keepContent: boolean }): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    await this.drain();
    const placeholder = this.deps.metadata.placeholderActivityId;
    if (options.keepContent && typeof placeholder === "string") {
      // Stopped before any text: the "Thinking..." placeholder (and its Stop
      // button) goes. Otherwise the caller still uses it for its note.
      delete this.deps.metadata.placeholderActivityId;
      await this.quietly(() => this.deps.transport.remove(placeholder));
    }
    if (!this.messageId) return;
    if (options.keepContent) {
      if (!this.stopped && this.shownText.trim()) {
        await this.quietly(() => this.endMessage(this.shownText));
      }
      return;
    }
    const id = this.messageId;
    this.deps.metadata.streamActive = false;
    await this.quietly(() => this.deps.transport.remove(id));
  }

  async startNewMessage(): Promise<void> {
    await this.drain();
    if (this.messageId && this.shownText.trim() && !this.stopped) {
      await this.quietly(() => this.endMessage(this.shownText));
    }
    this.messageId = undefined;
    this.text = "";
    this.shownText = "";
    this.sequence = 1;
    this.streamClosed = false;
  }

  // ===========================================================================
  // Internal
  // ===========================================================================

  private scheduleFlush(): void {
    if (this.timer) return;
    const interval =
      this.deps.intervalMs ?? DEFAULT_INTERVAL_MS[this.deps.mode];
    const wait = Math.max(0, this.lastSentAt + interval - Date.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      this.sending = this.sending.then(() => this.flush());
    }, wait);
  }

  /** Waits for a scheduled or running update. */
  private async drain(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      this.sending = this.sending.then(() => this.flush());
    }
    await this.sending;
  }

  private async flush(): Promise<void> {
    if (this.stopped || this.streamClosed) return;
    const text = this.text;
    // Past one message's size only the final reply (split) can show it.
    if (
      !text.trim() ||
      text === this.shownText ||
      byteLength(text) > MAX_STREAM_BYTES
    )
      return;
    this.lastSentAt = Date.now();
    try {
      if (this.deps.mode === "native") {
        const id = await this.deps.transport.send({
          type: "typing",
          text,
          ...(this.messageId && { id: this.messageId }),
          entities: [
            {
              type: "streaminfo",
              streamType: "streaming",
              streamSequence: this.sequence++,
              ...(this.messageId && { streamId: this.messageId }),
            },
          ],
        });
        this.messageId ??= id;
        this.deps.metadata.streamActive = true;
      } else {
        const card = this.streamingCard(text);
        const placeholder = this.deps.metadata.placeholderActivityId;
        if (!this.messageId && typeof placeholder === "string") {
          // The channel's "Thinking..." placeholder becomes the answer.
          delete this.deps.metadata.placeholderActivityId;
          this.messageId = placeholder;
        }
        if (this.messageId) {
          await this.deps.transport.update(this.messageId, card);
        } else {
          this.messageId = await this.deps.transport.send(card);
        }
      }
      this.shownText = text;
    } catch (error) {
      await this.onSendError(error);
    }
  }

  private async onSendError(error: unknown): Promise<void> {
    const message = errorMessage(error).toLowerCase();
    if (
      this.deps.mode === "native" &&
      message.includes("contentstreamnotallowed")
    ) {
      if (message.includes("exceeded streaming time")) {
        // Teams caps a stream's duration; the final text replaces it later.
        this.streamClosed = true;
        return;
      }
      this.stopped = true;
      this.deps.metadata.streamActive = false;
      logger.info("[MSTeamsReplyStream] The person stopped the answer");
      await this.quietly(async () => this.deps.onStoppedByUser?.());
      return;
    }
    if (message.includes("streaming api is not enabled")) {
      // This conversation cannot stream; the reply posts unstreamed.
      this.stopped = true;
      this.messageId = undefined;
      this.deps.metadata.streamActive = false;
      return;
    }
    logger.debug(
      { error: errorMessage(error), mode: this.deps.mode },
      "[MSTeamsReplyStream] Could not update the streamed answer",
    );
  }

  /** Replaces the streamed message with plain text and ends its stream. */
  private async endMessage(text: string): Promise<void> {
    const id = this.messageId;
    if (!id) return;
    this.deps.metadata.streamActive = false;
    if (this.deps.mode === "native" && !this.streamClosed) {
      await this.deps.transport.send({
        type: "message",
        id,
        text,
        entities: [
          {
            type: "streaminfo",
            streamType: "final",
            streamId: id,
            streamSequence: this.sequence++,
          },
        ],
      });
      return;
    }
    await this.deps.transport.update(id, {
      type: "message",
      text,
      attachments: [],
    });
  }

  private streamingCard(text: string): TeamsActivity {
    return {
      type: "message",
      text: "",
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: {
            type: "AdaptiveCard",
            $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
            version: "1.4",
            msteams: { width: "Full" },
            body: [{ type: "TextBlock", text, wrap: true }],
            ...(this.deps.stopData && {
              actions: [
                {
                  type: "Action.Submit",
                  title: "Stop",
                  data: this.deps.stopData,
                },
              ],
            }),
          },
        },
      ],
    };
  }

  private async quietly(fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      logger.debug(
        { error: errorMessage(error) },
        "[MSTeamsReplyStream] Ignored a failed update",
      );
    }
  }
}

/** Teams allows about one streaming update a second; edits are rate limited too. */
const DEFAULT_INTERVAL_MS = { native: 1_000, edit: 1_500 } as const;

/** Under Teams' ~28 KB message limit, with room for the activity around it. */
const MAX_STREAM_BYTES = 20_000;

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}
