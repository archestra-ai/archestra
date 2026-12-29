import { createHash, randomUUID } from "node:crypto";
import {
  buildSlackManifest,
  migrateSlackManifest,
  SLACK_BOT_EVENTS,
  SLACK_REQUIRED_BOT_SCOPES,
  slackHandleFor,
  TimeInMs,
} from "@archestra/shared";
import { WebClient, type WebClientOptions } from "@slack/web-api";
import sharp from "sharp";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { findManagedForCaller } from "@/auth/iac-managed-lock";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
import config from "@/config";
import logger from "@/logging";
import {
  AgentModel,
  ChatOpsConfigModel,
  OrganizationModel,
  SlackAgentBotLabelModel,
} from "@/models";
import { ngrokTunnelManager } from "@/ngrok-tunnel-manager";
import type {
  ChatOpsConnectionMode,
  SlackAgentBotConfig,
  SlackAppConfigToken,
  SlackAppMigrationResult,
  SlackDbConfig,
} from "@/types";
import { grantAgentChannelTools } from "./agent-channel-tools";
import { errorMessage } from "./utils";

/**
 * Creates the Slack app for an agent bot with Slack's App Manifest API, so an
 * admin does not copy a manifest by hand.
 *
 * Two Slack rules shape the flow:
 * - Creating an app needs an app configuration token. Each admin pastes their
 *   own once; it expires every 12 hours and is renewed here with its refresh
 *   token. Slack makes the token's owner the app's only collaborator, and
 *   offers no API to add others, so the admin adds their team on the app's
 *   Slack page.
 * - Installing an app needs a person to approve it, through an OAuth redirect
 *   that Slack only accepts over HTTPS. With an HTTPS public URL (a real domain
 *   or ngrok) the install is one click and the bot token arrives on its own;
 *   without one, the admin installs from the app's Slack page and pastes the
 *   bot token.
 *
 * Socket Mode also needs an app-level token, which Slack has no API to create,
 * so that one is always pasted.
 */
class SlackAppFactory {
  /** Apps whose manifest already asks for every required scope and event. */
  private readonly manifestsWithScopes = new Set<string>();

  /** Validate and store a user's app configuration token pair. */
  async saveConfigToken(params: {
    userId: string;
    accessToken: string;
    refreshToken: string;
  }): Promise<void> {
    // Rotating right away proves the refresh token works and yields a token
    // with a known expiry; the pasted access token's age is unknown.
    await this.rotate(params.refreshToken, params.userId);
    logger.info("[SlackAppFactory] Saved a Slack app configuration token");
  }

  /** Whether this user saved a configuration token of their own. */
  async hasConfigToken(userId: string): Promise<boolean> {
    return (await ChatOpsConfigModel.getSlackAppConfigToken(userId)) !== null;
  }

  /** Whether an app can be installed with one click (OAuth over HTTPS). */
  canInstallWithOAuth(): boolean {
    return this.publicBaseUrl().startsWith("https://");
  }

  /**
   * Create the Slack app for an agent bot and save it, not yet installed.
   * Returns where the admin goes next to install it.
   */
  async createAgentApp(params: {
    agentId: string;
    appName: string;
    connectionMode: ChatOpsConnectionMode;
    organizationId: string;
    /** Whose configuration token creates the app. */
    userId: string;
  }): Promise<{
    appId: string;
    installUrl: string;
    installMode: "oauth" | "manual";
  }> {
    const token = await this.getAccessToken(params.userId);
    const base = this.webhookBaseUrl();
    const webhookBase = `${base}/api/webhooks/chatops/slack/agents/${params.agentId}`;
    const oauth = this.canInstallWithOAuth();
    const manifest = JSON.parse(
      buildSlackManifest({
        appName: params.appName,
        connectionMode: params.connectionMode,
        webhookUrl: webhookBase,
        interactiveUrl: `${webhookBase}/interactive`,
        slashCommandUrl: "",
        slashCommands: false,
        ...(oauth && { redirectUrls: [this.callbackUrl()] }),
      }),
    );

    const { appId, credentials, oauthAuthorizeUrl } =
      await this.createFromManifest({ token, manifest });

    // A handle left at its default keeps following the agent's name.
    const agent = await AgentModel.findById(params.agentId);
    const handleFollowsAgent =
      Boolean(agent) &&
      params.appName ===
        slackHandleFor(await OrganizationModel.getAppName(), agent?.name ?? "");

    // No code declared this app, so labels left from a removed bot go.
    await SlackAgentBotLabelModel.syncLabels(params.agentId, []);
    // Saved disabled until installed: there is no bot token yet.
    const isNewBot = await ChatOpsConfigModel.saveSlackAgentBot({
      agentId: params.agentId,
      enabled: false,
      botToken: "",
      signingSecret: credentials.signing_secret,
      appId,
      connectionMode: params.connectionMode,
      appLevelToken: "",
      clientId: credentials.client_id,
      clientSecret: credentials.client_secret,
      managed: true,
      configTokenUserId: params.userId,
      handleFollowsAgent,
      ...(agent && { syncedAgentName: agent.name }),
    });
    if (isNewBot) await grantAgentChannelTools(params.agentId);
    logger.info(
      { agentId: params.agentId, appId },
      "[SlackAppFactory] Created a Slack app for an agent bot",
    );
    // The agent's icon becomes the app's icon.
    await this.syncAgentIdentity(params.agentId);

    return this.installLink({
      appId,
      oauthAuthorizeUrl: oauth ? oauthAuthorizeUrl : undefined,
      pending: {
        agentId: params.agentId,
        organizationId: params.organizationId,
      },
    });
  }

  /**
   * Create the router bot's Slack app — the one that answers as whichever
   * agent each DM or channel picks — and save it, not yet installed. Unlike an
   * agent's bot it has the /select-agent slash commands. Returns where the
   * admin goes next to install it.
   */
  async createRouterApp(params: {
    appName: string;
    connectionMode: ChatOpsConnectionMode;
    organizationId: string;
    /** Whose configuration token creates the app. */
    userId: string;
  }): Promise<{
    appId: string;
    installUrl: string;
    installMode: "oauth" | "manual";
  }> {
    const token = await this.getAccessToken(params.userId);
    const webhookBase = `${this.webhookBaseUrl()}/api/webhooks/chatops/slack`;
    const oauth = this.canInstallWithOAuth();
    const manifest = JSON.parse(
      buildSlackManifest({
        appName: params.appName,
        connectionMode: params.connectionMode,
        webhookUrl: webhookBase,
        interactiveUrl: `${webhookBase}/interactive`,
        slashCommandUrl: `${webhookBase}/slash-command`,
        slashCommands: true,
        ...(oauth && { redirectUrls: [this.callbackUrl()] }),
      }),
    );
    const { appId, credentials, oauthAuthorizeUrl } =
      await this.createFromManifest({ token, manifest });

    // Saved disabled until installed: there is no bot token yet.
    await ChatOpsConfigModel.saveSlackConfig({
      enabled: false,
      botToken: "",
      signingSecret: credentials.signing_secret,
      appId,
      connectionMode: params.connectionMode,
      appLevelToken: "",
      clientId: credentials.client_id,
      clientSecret: credentials.client_secret,
      managed: true,
      configTokenUserId: params.userId,
    });
    logger.info(
      { appId },
      "[SlackAppFactory] Created the router bot's Slack app",
    );

    return this.installLink({
      appId,
      oauthAuthorizeUrl: oauth ? oauthAuthorizeUrl : undefined,
      pending: { organizationId: params.organizationId },
    });
  }

  /**
   * Finish a one-click install: exchange Slack's code for the bot token and
   * enable the bot. `state` must be one this server issued, and is used once.
   * Returns the agent whose bot it is, or null for the router bot.
   */
  async completeOAuthInstall(params: {
    code: string;
    state: string;
  }): Promise<{ agentId: string | null }> {
    const key = installStateKey(params.state);
    const pending = await cacheManager.get<PendingInstall>(key);
    if (!pending) {
      throw new Error(
        `This install link expired. Start again from ${archestraMcpBranding.appName}.`,
      );
    }
    await cacheManager.delete(key);

    if (!pending.agentId) {
      const router = await ChatOpsConfigModel.getSlackConfig();
      if (!router?.clientId || !router.clientSecret) {
        throw new Error("The router bot's Slack app is no longer set up.");
      }
      const botToken = await this.exchangeInstallCode({
        clientId: router.clientId,
        clientSecret: router.clientSecret,
        code: params.code,
      });
      await ChatOpsConfigModel.saveSlackConfig({
        ...router,
        botToken,
        enabled: true,
      });
      return { agentId: null };
    }

    const bot = (await ChatOpsConfigModel.getSlackAgentBots()).find(
      (candidate) => candidate.agentId === pending.agentId,
    );
    if (!bot?.clientId || !bot.clientSecret) {
      throw new Error("This agent's Slack app is no longer set up.");
    }

    const botToken = await this.exchangeInstallCode({
      clientId: bot.clientId,
      clientSecret: bot.clientSecret,
      code: params.code,
    });
    await ChatOpsConfigModel.saveSlackAgentBot({
      ...bot,
      botToken,
      enabled: true,
    });
    return { agentId: pending.agentId };
  }

  /**
   * Delete from Slack an app Archestra created. Best effort: the bot is
   * disconnected either way, and an app someone created by hand is left alone.
   */
  async deleteCreatedApp(bot: SlackAgentBotConfig): Promise<void> {
    if (!(bot.managed || bot.clientId) || !bot.appId) return;
    try {
      const token = await this.getAccessToken(bot.configTokenUserId);
      await new WebClient().apps.manifest.delete({ token, app_id: bot.appId });
    } catch (error) {
      logger.warn(
        { error: errorMessage(error), appId: bot.appId },
        "[SlackAppFactory] Could not delete the Slack app; it stays in Slack",
      );
    }
  }

  /**
   * Bring every connected Slack app — the main app and each agent bot set up
   * by hand — up to the settings an app Archestra creates gets: the agent
   * experience (Stop button, streaming, suggested prompts) and the current
   * events and scopes. From then on Archestra manages them like apps it
   * created. Each app is patched, not replaced, so its name, icon, and URLs
   * stay. Slack cannot switch an app back from the agent experience.
   *
   * Uses the given user's token, which only works on apps they collaborate
   * on. So it leaves alone the bots another person's token manages: Slack
   * would refuse them, and their owner keeps them up to date. It leaves
   * alone the bots managed as code too, unless a service account asks.
   */
  async migrateExistingApps(params: {
    userId: string;
    organizationId: string;
  }): Promise<SlackAppMigrationResult[]> {
    const { userId } = params;
    const token = await this.getAccessToken(userId);
    const main = await ChatOpsConfigModel.getSlackConfig();
    const bots = await ChatOpsConfigModel.getSlackAgentBots();
    const managed = new Set(
      await findManagedForCaller({
        organizationId: params.organizationId,
        kind: "slackAgentBot",
        ids: bots.map((bot) => bot.agentId),
      }),
    );
    const targets: { appId: string; bot?: SlackAgentBotConfig }[] = [
      ...(main?.appId ? [{ appId: main.appId }] : []),
      ...bots.flatMap((bot) =>
        bot.appId &&
        !managed.has(bot.agentId) &&
        (!bot.configTokenUserId || bot.configTokenUserId === userId)
          ? [{ appId: bot.appId, bot }]
          : [],
      ),
    ];

    const results: SlackAppMigrationResult[] = [];
    for (const target of targets) {
      const agentId = target.bot?.agentId;
      try {
        const client = new WebClient();
        const exported = await client.apps.manifest.export({
          token,
          app_id: target.appId,
        });
        if (!exported.manifest) {
          throw new Error(exported.error ?? "Slack returned no manifest");
        }
        const updated = await client.apps.manifest.update({
          token,
          app_id: target.appId,
          // Slack's own export, patched: it is a valid manifest by construction.
          manifest: migrateSlackManifest(
            exported.manifest as Record<string, unknown>,
          ) as unknown as Parameters<
            WebClient["apps"]["manifest"]["update"]
          >[0]["manifest"],
        });
        if (target.bot) {
          await ChatOpsConfigModel.saveSlackAgentBot({
            ...target.bot,
            managed: true,
            configTokenUserId: target.bot.configTokenUserId ?? userId,
          });
        }
        results.push({
          appId: target.appId,
          ...(agentId && { agentId }),
          ok: true,
          ...(updated.permissions_updated && {
            reinstallUrl: `https://api.slack.com/apps/${target.appId}/oauth`,
          }),
        });
      } catch (error) {
        logger.warn(
          { error: errorMessage(error), appId: target.appId },
          "[SlackAppFactory] Could not migrate a Slack app",
        );
        results.push({
          appId: target.appId,
          ...(agentId && { agentId }),
          ok: false,
          error: errorMessage(error),
        });
      }
    }
    // Named in the result, so the person sees why their app was not updated.
    for (const bot of bots)
      if (bot.appId && managed.has(bot.agentId))
        results.push({
          appId: bot.appId,
          agentId: bot.agentId,
          ok: false,
          error: "Managed as code, so only a service account can change it",
        });
    return results;
  }

  /**
   * Keep managed apps subscribed to current events as well as required scopes.
   * A reinstall alone cannot restore missing event subscriptions. Checked once
   * per app and requirement list per process. Never throws.
   */
  async ensureManifestScopes(
    bot: SlackDbConfig | SlackAgentBotConfig,
    clientOptions?: WebClientOptions,
  ): Promise<void> {
    if (!bot.appId || !(bot.managed || bot.clientId)) return;
    const key = `${bot.appId}:${SLACK_REQUIRED_BOT_SCOPES.join(",")}:${SLACK_BOT_EVENTS.join(",")}`;
    if (this.manifestsWithScopes.has(key)) return;
    try {
      if (!(await this.hasTokenFor(bot))) return;
      const token = await this.getAccessToken(
        bot.configTokenUserId,
        clientOptions,
      );
      const client = new WebClient(undefined, clientOptions);
      const exported = await client.apps.manifest.export({
        token,
        app_id: bot.appId,
      });
      if (!exported.manifest) {
        throw new Error(exported.error ?? "Slack returned no manifest");
      }
      const manifest = exported.manifest as Record<string, unknown>;
      const asked =
        (manifest.oauth_config as { scopes?: { bot?: string[] } } | undefined)
          ?.scopes?.bot ?? [];
      const settings = manifest.settings as
        | { event_subscriptions?: { bot_events?: string[] } }
        | undefined;
      const subscribed = settings?.event_subscriptions?.bot_events ?? [];
      if (
        !SLACK_REQUIRED_BOT_SCOPES.every((scope) => asked.includes(scope)) ||
        !SLACK_BOT_EVENTS.every((event) => subscribed.includes(event))
      ) {
        const updated = migrateSlackManifest(manifest) as {
          oauth_config: { scopes: { bot: string[] } };
          settings: { event_subscriptions: { bot_events: string[] } };
        };
        updated.oauth_config.scopes.bot = [
          ...new Set([...asked, ...SLACK_REQUIRED_BOT_SCOPES]),
        ];
        updated.settings.event_subscriptions.bot_events = [
          ...new Set([...subscribed, ...SLACK_BOT_EVENTS]),
        ];
        await client.apps.manifest.update({
          token,
          app_id: bot.appId,
          // Slack's own export, patched: it is a valid manifest by construction.
          manifest: updated as unknown as Parameters<
            WebClient["apps"]["manifest"]["update"]
          >[0]["manifest"],
        });
        logger.info(
          { appId: bot.appId },
          "[SlackAppFactory] Added required scopes and events to a Slack app's manifest",
        );
      }
      this.manifestsWithScopes.add(key);
    } catch (error) {
      logger.warn(
        { error: errorMessage(error), appId: bot.appId },
        "[SlackAppFactory] Could not add required scopes and events to a Slack app's manifest",
      );
    }
  }

  /**
   * Point an existing app at one agent, as if Archestra had created it for that
   * agent: the agent experience, its own webhook URLs, and no slash commands
   * (those route to whichever agent a channel picks). Returns whether Slack
   * wants it reinstalled for changed scopes.
   */
  async retargetAppToAgent(params: {
    appId: string;
    agentId: string;
    connectionMode: ChatOpsConnectionMode;
    /** Whose configuration token updates the app. */
    userId: string;
  }): Promise<{ reinstallUrl?: string }> {
    const token = await this.getAccessToken(params.userId);
    const client = new WebClient();
    const exported = await client.apps.manifest.export({
      token,
      app_id: params.appId,
    });
    if (!exported.manifest) {
      throw new Error(exported.error ?? "Slack returned no manifest");
    }

    const manifest = migrateSlackManifest(
      exported.manifest as Record<string, unknown>,
    ) as {
      features?: Record<string, unknown>;
      settings?: {
        event_subscriptions?: Record<string, unknown>;
        interactivity?: Record<string, unknown>;
      };
    };
    if (manifest.features) delete manifest.features.slash_commands;
    if (params.connectionMode === "webhook" && manifest.settings) {
      const webhookBase = `${this.webhookBaseUrl()}/api/webhooks/chatops/slack/agents/${params.agentId}`;
      manifest.settings.event_subscriptions = {
        ...manifest.settings.event_subscriptions,
        request_url: webhookBase,
      };
      manifest.settings.interactivity = {
        ...manifest.settings.interactivity,
        is_enabled: true,
        request_url: `${webhookBase}/interactive`,
      };
    }

    const updated = await client.apps.manifest.update({
      token,
      app_id: params.appId,
      // Slack's own export, patched: it is a valid manifest by construction.
      manifest: manifest as unknown as Parameters<
        WebClient["apps"]["manifest"]["update"]
      >[0]["manifest"],
    });
    return updated.permissions_updated
      ? { reinstallUrl: `https://api.slack.com/apps/${params.appId}/oauth` }
      : {};
  }

  /**
   * Keep a managed bot looking like its agent: the agent's icon as the app
   * icon and, while the handle follows the agent, the agent's name as the
   * bot's name. Compares against what it last applied, so calling it after
   * any agent edit is cheap and a no-op when nothing relevant changed. Never
   * throws: a refusal is saved on the bot for the settings page to show.
   */
  async syncAgentIdentity(agentId: string): Promise<void> {
    try {
      const bot = (await ChatOpsConfigModel.getSlackAgentBots()).find(
        (candidate) => candidate.agentId === agentId,
      );
      if (!bot?.appId || !(bot.managed || bot.clientId)) return;
      if (!(await this.hasTokenFor(bot))) return;
      const agent = await AgentModel.findById(agentId);
      if (!agent) return;

      const renameTo =
        bot.handleFollowsAgent && agent.name !== bot.syncedAgentName
          ? slackHandleFor(await OrganizationModel.getAppName(), agent.name)
          : null;
      const icon = parseImageDataUrl(agent.icon);
      const iconHash = icon
        ? createHash("sha256")
            .update(agent.icon ?? "")
            .digest("hex")
        : undefined;
      const updateIcon = Boolean(icon) && iconHash !== bot.syncedIconHash;
      if (!renameTo && !updateIcon) return;

      const token = await this.getAccessToken(bot.configTokenUserId);
      const errors: string[] = [];
      let syncedAgentName = bot.syncedAgentName;
      let syncedIconHash = bot.syncedIconHash;

      if (renameTo) {
        try {
          await this.renameApp({ token, appId: bot.appId, name: renameTo });
          syncedAgentName = agent.name;
        } catch (error) {
          errors.push(`Name: ${errorMessage(error)}`);
        }
      }
      if (icon && updateIcon) {
        try {
          await this.setAppIcon({ token, appId: bot.appId, icon });
          syncedIconHash = iconHash;
        } catch (error) {
          errors.push(`Icon: ${errorMessage(error)}`);
        }
      }

      const latest = (await ChatOpsConfigModel.getSlackAgentBots()).find(
        (candidate) => candidate.agentId === agentId,
      );
      if (!latest) return;
      await ChatOpsConfigModel.saveSlackAgentBot({
        ...latest,
        ...(syncedAgentName && { syncedAgentName }),
        ...(syncedIconHash && { syncedIconHash }),
        identitySyncError: errors.length > 0 ? errors.join(" · ") : undefined,
      });
    } catch (error) {
      logger.warn(
        { error: errorMessage(error), agentId },
        "[SlackAppFactory] Could not sync the bot's name or icon",
      );
    }
  }

  /** Where Slack sends the browser back after an install. */
  callbackUrl(): string {
    return `${this.publicBaseUrl()}/api/webhooks/chatops/slack/oauth/callback`;
  }

  // ===========================================================================
  // Private Methods
  // ===========================================================================

  /** Create an app from a manifest with a configuration token. */
  private async createFromManifest(params: {
    token: string;
    manifest: Parameters<
      WebClient["apps"]["manifest"]["create"]
    >[0]["manifest"];
  }): Promise<{
    appId: string;
    credentials: {
      signing_secret: string;
      client_id?: string;
      client_secret?: string;
    };
    oauthAuthorizeUrl?: string;
  }> {
    const created = await new WebClient().apps.manifest.create(params);
    const appId = created.app_id;
    const credentials = created.credentials;
    if (!created.ok || !appId || !credentials?.signing_secret) {
      throw new Error(created.error ?? "Slack did not return the new app");
    }
    return {
      appId,
      credentials: {
        ...credentials,
        signing_secret: credentials.signing_secret,
      },
      oauthAuthorizeUrl: created.oauth_authorize_url,
    };
  }

  /**
   * Where the admin installs a new app: a one-click OAuth link that comes back
   * to this server when Slack offered one, else the app's own Slack page.
   */
  private async installLink(params: {
    appId: string;
    oauthAuthorizeUrl: string | undefined;
    pending: PendingInstall;
  }): Promise<{
    appId: string;
    installUrl: string;
    installMode: "oauth" | "manual";
  }> {
    const { appId } = params;
    if (!params.oauthAuthorizeUrl) {
      return {
        appId,
        installUrl: `https://api.slack.com/apps/${appId}/oauth`,
        installMode: "manual",
      };
    }
    const state = randomUUID();
    await cacheManager.set(
      installStateKey(state),
      params.pending,
      INSTALL_STATE_TTL_MS,
    );
    const installUrl = new URL(params.oauthAuthorizeUrl);
    installUrl.searchParams.set("redirect_uri", this.callbackUrl());
    installUrl.searchParams.set("state", state);
    return { appId, installUrl: installUrl.toString(), installMode: "oauth" };
  }

  /** Trade the code Slack sent back after an install for the bot token. */
  private async exchangeInstallCode(params: {
    clientId: string;
    clientSecret: string;
    code: string;
  }): Promise<string> {
    const access = await new WebClient().oauth.v2.access({
      client_id: params.clientId,
      client_secret: params.clientSecret,
      code: params.code,
      redirect_uri: this.callbackUrl(),
    });
    if (!access.ok || !access.access_token) {
      throw new Error(access.error ?? "Slack did not return a bot token");
    }
    return access.access_token;
  }

  /**
   * A live configuration token, renewed when it is close to expiring: the
   * user's own, or without a user the organization-wide one.
   */
  private async getAccessToken(
    userId?: string,
    clientOptions?: WebClientOptions,
  ): Promise<string> {
    const saved = await ChatOpsConfigModel.getSlackAppConfigToken(userId);
    if (!saved) {
      throw new Error(
        `Add a Slack app configuration token so ${archestraMcpBranding.appName} can create Slack apps.`,
      );
    }
    if (saved.expiresAt - Date.now() > ROTATE_BEFORE_EXPIRY_MS) {
      return saved.accessToken;
    }
    return (await this.rotate(saved.refreshToken, userId, clientOptions))
      .accessToken;
  }

  /** Whether the token that manages this bot's app is still saved. */
  private async hasTokenFor(bot: SlackDbConfig): Promise<boolean> {
    return (
      (await ChatOpsConfigModel.getSlackAppConfigToken(
        bot.configTokenUserId,
      )) !== null
    );
  }

  /** Set the app's name and its bot's name, which is also its @handle. */
  private async renameApp(params: {
    token: string;
    appId: string;
    name: string;
  }): Promise<void> {
    const client = new WebClient();
    const exported = await client.apps.manifest.export({
      token: params.token,
      app_id: params.appId,
    });
    if (!exported.manifest) {
      throw new Error(exported.error ?? "Slack returned no manifest");
    }
    const manifest = exported.manifest as {
      display_information?: Record<string, unknown>;
      features?: { bot_user?: Record<string, unknown> };
    };
    manifest.display_information = {
      ...manifest.display_information,
      name: params.name,
    };
    manifest.features = {
      ...manifest.features,
      bot_user: { ...manifest.features?.bot_user, display_name: params.name },
    };
    await client.apps.manifest.update({
      token: params.token,
      app_id: params.appId,
      manifest: manifest as unknown as Parameters<
        WebClient["apps"]["manifest"]["update"]
      >[0]["manifest"],
    });
  }

  /**
   * Upload an image as the app's icon (Slack's apps.icon.set). Slack takes
   * only squares between 512 and 2000 px, so the agent's icon is fitted into a
   * 512 px square first: scaled up or down, padded with transparency.
   */
  private async setAppIcon(params: {
    token: string;
    appId: string;
    icon: { contentType: string; data: Buffer };
  }): Promise<void> {
    const png = await sharp(params.icon.data, {
      limitInputPixels: MAX_ICON_INPUT_PIXELS,
    })
      .resize(SLACK_ICON_SIZE, SLACK_ICON_SIZE, {
        fit: "contain",
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      })
      .png()
      .toBuffer();
    // A `name` on the buffer gives the multipart upload its filename.
    const file = Object.assign(png, { name: "icon.png" });
    const result = await new WebClient().apiCall("apps.icon.set", {
      token: params.token,
      app_id: params.appId,
      file,
    });
    if (!result.ok) {
      throw new Error(result.error ?? "Slack refused the icon");
    }
  }

  private async rotate(
    refreshToken: string,
    userId?: string,
    clientOptions?: WebClientOptions,
  ): Promise<SlackAppConfigToken> {
    const rotated = await new WebClient(
      undefined,
      clientOptions,
    ).tooling.tokens.rotate({
      refresh_token: refreshToken,
    });
    if (!rotated.ok || !rotated.token || !rotated.refresh_token) {
      throw new Error(rotated.error ?? "Slack did not renew the token");
    }
    const token = {
      accessToken: rotated.token,
      // Each rotation issues a new refresh token; the old one stops working.
      refreshToken: rotated.refresh_token,
      expiresAt: rotated.exp
        ? rotated.exp * 1000
        : Date.now() + CONFIG_TOKEN_LIFETIME_MS,
    };
    await ChatOpsConfigModel.saveSlackAppConfigToken(token, userId);
    return token;
  }

  /** Provider delivery is independent of the browser's OAuth redirect. */
  private webhookBaseUrl(): string {
    return config.chatops.webhookBaseUrl ?? this.publicBaseUrl();
  }

  /** The browser-facing origin used for Slack's OAuth redirect. */
  private publicBaseUrl(): string {
    const ngrokDomain = ngrokTunnelManager.getPublicDomain();
    if (ngrokDomain) {
      return `https://${ngrokDomain.replace(/^https?:\/\//, "")}`;
    }
    return config.frontendBaseUrl.replace(/\/$/, "");
  }
}

export const slackAppFactory = new SlackAppFactory();

// =============================================================================
// Internal Helpers
// =============================================================================

/** Renew a configuration token this long before Slack expires it. */
const ROTATE_BEFORE_EXPIRY_MS = 10 * TimeInMs.Minute;

const CONFIG_TOKEN_LIFETIME_MS = 12 * TimeInMs.Hour;

/** Slack app icons are squares of 512–2000 px; the smallest keeps uploads light. */
const SLACK_ICON_SIZE = 512;

/** Refuse to decode an icon bigger than 4096×4096 (a decompression bomb). */
const MAX_ICON_INPUT_PIXELS = 4096 * 4096;

/** Slack's authorization code lives 10 minutes; the link a little longer. */
/** An install in progress: the agent whose bot it is, or none for the router bot. */
type PendingInstall = { agentId?: string; organizationId: string };

const INSTALL_STATE_TTL_MS = 30 * TimeInMs.Minute;

/**
 * An agent icon that Slack can use: an uploaded image (a base64 data URL).
 * An emoji icon is not an image file, so it has no Slack app icon.
 */
function parseImageDataUrl(
  icon: string | null | undefined,
): { contentType: string; data: Buffer } | null {
  const match = icon?.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
  if (!match) return null;
  return { contentType: match[1], data: Buffer.from(match[2], "base64") };
}

function installStateKey(state: string): AllowedCacheKey {
  return `${CacheKey.SlackAppInstallState}-${state}` as AllowedCacheKey;
}
