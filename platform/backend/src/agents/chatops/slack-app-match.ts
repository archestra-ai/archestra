import { ErrorCode, type WebClient } from "@slack/web-api";
import type { SlackDbConfig } from "@/types";

/**
 * Socket Mode takes a bot token and an app-level token, and Slack accepts any
 * valid pair: with tokens of two apps, the socket receives one app's events
 * while replies go out as the other. Returns what belongs to which app when
 * they differ, or null when they match or Slack does not say.
 *
 * Throws only when the request to Slack itself fails.
 */
export async function describeSlackAppMismatch(params: {
  /** A client with the bot token. */
  client: WebClient;
  /** The bot token's `bot_id` from auth.test. */
  botId: string | null | undefined;
  config: Pick<SlackDbConfig, "appId" | "appLevelToken">;
}): Promise<string | null> {
  const { client, botId, config } = params;
  const apps = [
    { name: "Bot Token", appId: await getBotAppId(client, botId) },
    {
      name: "App-Level Token",
      appId: getAppLevelTokenAppId(config.appLevelToken),
    },
    { name: "App ID", appId: config.appId.trim() },
  ].filter(({ appId }) => appId);
  if (new Set(apps.map(({ appId }) => appId)).size < 2) return null;

  const found = apps.map(({ name, appId }) => `${name} (${appId})`).join(", ");
  return `These belong to different Slack apps: ${found}. Copy all of them from the same Slack app.`;
}

// === internal helpers ===

async function getBotAppId(
  client: WebClient,
  botId: string | null | undefined,
): Promise<string | undefined> {
  if (!botId) return undefined;
  try {
    return (await client.bots.info({ bot: botId })).bot?.app_id;
  } catch (error) {
    // Slack answered but does not say, such as for a hand-made app without
    // the users:read scope.
    if ((error as { code?: unknown }).code === ErrorCode.PlatformError)
      return undefined;
    throw error;
  }
}

/** Slack puts the app's ID in the token: `xapp-1-<app ID>-<number>-<secret>`. */
function getAppLevelTokenAppId(token: string | undefined): string | undefined {
  return token?.match(/^xapp-\d+-(A[A-Z0-9]+)-/)?.[1];
}
