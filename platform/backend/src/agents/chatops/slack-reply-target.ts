import { TimeInMs } from "@archestra/shared";
import type { WebClient } from "@slack/web-api";
import { CacheKey, cacheManager } from "@/cache-manager";
import logger from "@/logging";
import type { IncomingChatMessage } from "@/types/chatops";
import { errorMessage } from "./utils";

export class SlackReplyTarget {
  readonly threadTs: string | undefined;

  constructor(
    private readonly params: {
      client: WebClient | null;
      message: Pick<
        IncomingChatMessage,
        "messageId" | "channelId" | "threadId" | "metadata"
      >;
      workspaceId: string | null;
      allowChannelPost?: boolean;
    },
  ) {
    this.threadTs = params.allowChannelPost
      ? undefined
      : params.message.threadId || params.message.messageId;
  }

  async isAvailable(verifySource = false): Promise<boolean> {
    const { client, message, workspaceId } = this.params;
    if (!this.threadTs && !this.params.allowChannelPost) return false;
    const timestamps = [...new Set([this.threadTs, message.messageId])].filter(
      (ts): ts is string => Boolean(ts),
    );
    for (const ts of timestamps) {
      if (
        await cacheManager.get<boolean>(
          deletedMessageKey({ workspaceId, channelId: message.channelId, ts }),
        )
      ) {
        return false;
      }
    }
    if (verifySource) {
      if (!client) return false;
      const sourceTimestamps =
        message.metadata?.eventType === "message" ||
        message.metadata?.eventType === "app_mention"
          ? timestamps
          : this.threadTs
            ? [this.threadTs]
            : [];
      for (const ts of sourceTimestamps) {
        try {
          const result = await client.reactions.get({
            channel: message.channelId,
            timestamp: ts,
          });
          const subtype =
            result.message && "subtype" in result.message
              ? result.message.subtype
              : undefined;
          if (subtype === "tombstone" || subtype === "message_deleted") {
            await recordSlackMessageDeleted({
              workspaceId,
              channelId: message.channelId,
              ts,
            });
            return false;
          }
        } catch (error) {
          if (!isSlackMessageMissing(error)) {
            logger.warn(
              { error: errorMessage(error), channelId: message.channelId },
              "[SlackReplyTarget] Could not verify the reply target; skipping delivery",
            );
            return false;
          }
          await recordSlackMessageDeleted({
            workspaceId,
            channelId: message.channelId,
            ts,
          });
          return false;
        }
      }
      return this.isAvailable();
    }
    return true;
  }
}

export async function recordSlackMessageDeleted(params: {
  workspaceId: string | null;
  channelId: string;
  ts: string;
}): Promise<void> {
  await cacheManager.set(deletedMessageKey(params), true, TimeInMs.Day);
}

export function isSlackMessageMissing(error: unknown): boolean {
  const code = (error as { data?: { error?: string } } | null)?.data?.error;
  return code === "thread_not_found" || code === "message_not_found";
}

function deletedMessageKey(params: {
  workspaceId: string | null;
  channelId: string;
  ts: string;
}): `${typeof CacheKey.SlackDeletedMessage}-${string}` {
  return `${CacheKey.SlackDeletedMessage}-${params.workspaceId ?? ""}:${params.channelId}:${params.ts}`;
}
