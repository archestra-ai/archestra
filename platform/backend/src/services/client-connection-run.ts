import { randomBytes } from "node:crypto";
import type { ConnectResultDetails } from "@archestra/shared/connect";
import type { ConnectSetupPart } from "@archestra/shared/connection-setup";
import { INSTALLER_CLIENT_LABELS } from "@archestra/shared/connection-setup";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
import logger from "@/logging";
import AgentModel from "@/models/agent";
import ConnectionSetupModel from "@/models/connection-setup";
import PluginModel from "@/models/plugin";
import { CONNECT_PLAN_BUILDERS } from "@/services/agent-connection-setup/plans";
import { sha256Hex } from "@/services/connect-tickets";
import { ApiError } from "@/types";
import type { ConnectPageChoices } from "@/types/client-connection";
import type {
  ConnectRun,
  ConnectRunState,
  StartConnectRun,
} from "@/types/client-connection-run";
import type {
  ConnectionSetup,
  ConnectionSetupClientId,
  ConnectionSetupPlatform,
} from "@/types/connection-setup";

/**
 * Connect runs: the Connect page's click on "Connect {App}", which the
 * `archestra` program names to the server, so that the page can show the
 * connect as it goes. The page makes a run and puts its id in the
 * `archestra://` link and in the address of the program's download. The
 * program takes the run (once), names it when it starts the approval, or
 * when it gets the fresh plan of a setup it kept, and reports the result as
 * always; the run follows each step.
 *
 * A run id is not a credential: it lets the program name the page's click,
 * nothing more. The approval in the browser and the sign-in stay as they
 * are, and only the run's own user moves it on by approving: another
 * account's decision ends it.
 *
 * Runs live in the shared cache, as the approval requests do, under the
 * SHA-256 of their id.
 */
class ClientConnectionRunService {
  async start(
    params: StartConnectRun & { userId: string; organizationId: string },
  ): Promise<{ id: string; expiresAt: string }> {
    if (!CONNECT_PLAN_BUILDERS[params.clientId]) {
      throw new ApiError(
        400,
        `${INSTALLER_CLIENT_LABELS[params.clientId]} cannot be connected from a link yet.`,
      );
    }
    const id = randomBytes(16).toString("hex");
    const now = Date.now();
    const record: RunRecord = {
      userId: params.userId,
      organizationId: params.organizationId,
      clientId: params.clientId,
      platform: params.platform,
      gateway: params.gateway,
      plugins: params.plugins,
      exclude: params.exclude,
      state: "waiting",
      takeBy: now + TAKE_WINDOW_MS,
      keepUntil: now + KEEP_MS,
    };
    try {
      await cacheManager.set(runKey(sha256Hex(id)), record, KEEP_MS);
    } catch (error) {
      throw unavailable(error);
    }
    return { id, expiresAt: new Date(record.takeBy).toISOString() };
  }

  /** The run as its own user sees it. Another user's run is unknown. */
  async get(params: { id: string; userId: string }): Promise<ConnectRun> {
    let record: RunRecord | undefined;
    try {
      record = await cacheManager.get<RunRecord>(runKey(sha256Hex(params.id)), {
        throwOnError: true,
      });
    } catch (error) {
      throw unavailable(error);
    }
    if (!record || record.userId !== params.userId) {
      throw new ApiError(404, UNKNOWN_RUN);
    }
    return view(record);
  }

  /** The program says it has the run. Once only. */
  async take(id: string): Promise<{ clientId: ConnectionSetupClientId }> {
    try {
      return await withRun(sha256Hex(id), async (record, save) => {
        if (!record) throw new ApiError(404, UNKNOWN_RUN);
        if (record.state !== "waiting") {
          throw new ApiError(409, "This connect run was already taken.");
        }
        if (currentState(record) === "expired") {
          throw new ApiError(
            410,
            "This connect run expired. Press Connect on the page again.",
          );
        }
        await save({ ...record, state: "taken", takenAt: Date.now() });
        logger.info(
          { clientId: record.clientId, platform: record.platform },
          "connect: archestra took a connect run",
        );
        return { clientId: record.clientId };
      });
    } catch (error) {
      throw unavailable(error);
    }
  }

  /**
   * The program names its run as it starts the approval. Returns the key of
   * the run to keep with the request and the page's choices for the run's
   * app, which the approval starts that app from; or null when the run
   * cannot follow this approval: unknown, not taken, expired, of another
   * system, or for an app the request does not list. The approval goes on
   * without it.
   */
  async linkApproval(params: {
    run: string;
    requestId: string;
    clientIds: ConnectionSetupClientId[];
    platform: ConnectionSetupPlatform;
    expiresAt: number;
  }): Promise<{
    runHash: string;
    clientId: ConnectionSetupClientId;
    choices: ConnectPageChoices | null;
  } | null> {
    const runHash = sha256Hex(params.run);
    try {
      return await withRun(runHash, async (record, save) => {
        if (
          !record ||
          currentState(record) !== "taken" ||
          record.platform !== params.platform ||
          !params.clientIds.includes(record.clientId)
        ) {
          logger.info(
            {
              state: record ? currentState(record) : "unknown",
              samePlatform: record?.platform === params.platform,
              sameApp: !!record && params.clientIds.includes(record.clientId),
            },
            "connect: a connect run did not fit the approval it named",
          );
          return null;
        }
        await save({
          ...record,
          state: "approval",
          approval: {
            requestId: params.requestId,
            expiresAt: params.expiresAt,
          },
        });
        return {
          runHash,
          clientId: record.clientId,
          choices: pageChoices(record),
        };
      });
    } catch (error) {
      logger.warn(
        { error: errorText(error) },
        "connect: a connect run could not follow its approval",
      );
      return null;
    }
  }

  /**
   * The approval of the request a run follows. `bound` is null for a denial;
   * an approval that leaves the run's app out declines the run. Only the
   * run's own user moves it on; another account's decision ends it.
   */
  async recordDecision(params: {
    runHash: string;
    userId: string;
    bound: Array<{ clientId: ConnectionSetupClientId; setupId: string }> | null;
  }): Promise<void> {
    try {
      await withRun(params.runHash, async (record, save, cache) => {
        if (!record || record.state !== "approval") return;
        const setup = params.bound?.find(
          (entry) => entry.clientId === record.clientId,
        );
        // Another account decided the request the run named: the run ends
        // for its own user. An approval connects the app on the computer to
        // that account, which the page says.
        if (record.userId !== params.userId) {
          await save({
            ...record,
            state: "declined",
            ...(setup ? { approvedByAnotherAccount: true } : {}),
          });
          return;
        }
        if (!setup) {
          await save({ ...record, state: "declined" });
          return;
        }
        await save({ ...record, state: "working", setupId: setup.setupId });
        const ttl = record.keepUntil - Date.now();
        if (ttl > 0) {
          await cache.set(runOfSetupKey(setup.setupId), params.runHash, ttl);
        }
      });
    } catch (error) {
      logger.warn(
        { error: errorText(error) },
        "connect: a connect run missed its approval",
      );
    }
  }

  /**
   * Whether a run can follow the fresh plan of a setup: the program names
   * its run as it connects an app again with the setup it kept, with no
   * approval. `follows`: the key of the run to pass to
   * {@link recordRefresh}. `anotherAccount`: the run is another account's
   * than the setup's, so this setup must not answer that account's click.
   * `fromPage`: the page chose the parts, which the setup gives.
   * `otherChoices`: the page asked for other parts, another gateway or other
   * plugins than the setup has, so the click needs its own approval, which
   * starts from the page's choices. Null: the run cannot follow (unknown, not
   * taken, expired, of another system or app); the plan goes on without it.
   */
  async forRefresh(params: {
    run: string;
    setup: KeptSetup;
  }): Promise<
    | { follows: string; fromPage: boolean }
    | "anotherAccount"
    | "otherChoices"
    | null
  > {
    const runHash = sha256Hex(params.run);
    try {
      const record = await cacheManager.get<RunRecord>(runKey(runHash), {
        throwOnError: true,
      });
      if (
        !record ||
        currentState(record) !== "taken" ||
        record.platform !== params.setup.platform ||
        record.clientId !== params.setup.clientId
      ) {
        return null;
      }
      if (
        record.userId !== params.setup.userId ||
        record.organizationId !== params.setup.organizationId
      ) {
        return "anotherAccount";
      }
      const choices = pageChoices(record);
      // A comparison that fails asks for the approval: the kept setup must
      // not stand in for choices that nobody checked.
      if (
        choices &&
        (await differsFromPage(params.setup, choices).catch((error) => {
          logger.warn(
            { error: errorText(error) },
            "connect: the page's choices could not be compared with the kept setup",
          );
          return true;
        }))
      ) {
        return "otherChoices";
      }
      return { follows: runHash, fromPage: choices !== null };
    } catch (error) {
      logger.warn(
        { error: errorText(error) },
        "connect: a connect run could not follow its fresh plan",
      );
      return null;
    }
  }

  /**
   * The Connect page's choices of a run that a signed-in program took: the
   * server builds the app's setup from them, with no approval. Null when the
   * run cannot answer this program (unknown, not taken, expired, of another
   * system, or another account's click): the setup then starts from the
   * defaults, and the run does not follow it.
   */
  async choicesOf(params: {
    run: string;
    userId: string;
    organizationId: string;
    platform: ConnectionSetupPlatform;
  }): Promise<{
    clientId: ConnectionSetupClientId;
    gateway?: string;
    plugins?: string[];
    exclude?: ConnectSetupPart[];
  } | null> {
    try {
      const record = await cacheManager.get<RunRecord>(
        runKey(sha256Hex(params.run)),
        { throwOnError: true },
      );
      if (
        !record ||
        currentState(record) !== "taken" ||
        record.platform !== params.platform ||
        record.userId !== params.userId ||
        record.organizationId !== params.organizationId
      ) {
        return null;
      }
      return {
        clientId: record.clientId,
        gateway: record.gateway,
        plugins: record.plugins,
        exclude: record.exclude,
      };
    } catch (error) {
      logger.warn(
        { error: errorText(error) },
        "connect: the choices of a connect run could not be read",
      );
      return null;
    }
  }

  /**
   * The fresh plan the program got for a setup, for the run it named: the
   * run goes on to the setup with no approval. Never fails the plan.
   */
  async recordRefresh(params: {
    runHash: string;
    setupId: string;
    signIn: { howTo: string } | null;
  }): Promise<void> {
    try {
      await withRun(params.runHash, async (record, save, cache) => {
        if (!record || currentState(record) !== "taken") return;
        await save({
          ...record,
          state: "working",
          reconnect: true,
          setupId: params.setupId,
          plan: { signIn: params.signIn },
        });
        const ttl = record.keepUntil - Date.now();
        if (ttl > 0) {
          await cache.set(runOfSetupKey(params.setupId), params.runHash, ttl);
        }
      });
    } catch (error) {
      logger.warn(
        { error: errorText(error) },
        "connect: a connect run missed its fresh plan",
      );
    }
  }

  /**
   * The plan the program redeemed for a setup, for the run that setup was
   * approved for: whether a sign-in to the MCP gateway ends the connect, and
   * how to do it by hand. Never fails the redemption.
   */
  async recordPlan(params: {
    setupId: string;
    signIn: { howTo: string } | null;
  }): Promise<void> {
    try {
      const runHash = await cacheManager.get<string>(
        runOfSetupKey(params.setupId),
      );
      if (!runHash) return;
      await withRun(runHash, async (record, save) => {
        if (!record || record.setupId !== params.setupId) return;
        await save({ ...record, plan: { signIn: params.signIn } });
      });
    } catch (error) {
      logger.warn(
        { error: errorText(error) },
        "connect: a connect run missed its plan",
      );
    }
  }

  /**
   * The program's report of a setup's outcome, for the run that setup was
   * approved for. A second report (after the sign-in) updates it. Never
   * fails the report.
   */
  async recordResult(params: {
    revokeToken: string;
    setupId?: string;
    outcome: "applied" | "failed";
    details?: ConnectResultDetails;
  }): Promise<void> {
    try {
      const setup = params.setupId
        ? await ConnectionSetupModel.findById(params.setupId)
        : await ConnectionSetupModel.findByRevokeTokenHash(
            sha256Hex(params.revokeToken),
          );
      if (!setup) return;
      const runHash = await cacheManager.get<string>(runOfSetupKey(setup.id));
      if (!runHash) return;
      await withRun(runHash, async (record, save) => {
        if (!record || record.setupId !== setup.id) return;
        const earlier = record.result;
        await save({
          ...record,
          state: params.outcome === "applied" ? "done" : "failed",
          result: {
            outcome: params.outcome,
            parts: params.details?.parts ?? earlier?.parts,
            signIn: params.details?.signIn ?? earlier?.signIn,
            reportedAt: Date.now(),
          },
        });
      });
    } catch (error) {
      logger.warn(
        { error: errorText(error) },
        "connect: a connect run missed its result",
      );
    }
  }
}

export const clientConnectionRunService = new ClientConnectionRunService();

// === Internal helpers

/** The program must take a run within this time of the click. */
const TAKE_WINDOW_MS = 15 * 60 * 1000;
/** A taken run must start its approval within this time. */
const START_WINDOW_MS = 10 * 60 * 1000;
/** Long enough for the approval, the setup and the sign-in after a late take. */
const KEEP_MS = 60 * 60 * 1000;
const UNKNOWN_RUN = "Unknown connect run.";
const CACHE_UNAVAILABLE =
  "Connection status is temporarily unavailable. Retry this request.";

interface RunRecord {
  userId: string;
  organizationId: string;
  clientId: ConnectionSetupClientId;
  platform: ConnectionSetupPlatform;
  gateway?: string;
  plugins?: string[];
  exclude?: ConnectSetupPart[];
  /** As stored: `expired` is worked out on read. */
  state: Exclude<ConnectRunState, "expired">;
  takeBy: number;
  keepUntil: number;
  takenAt?: number;
  approval?: { requestId: string; expiresAt: number };
  /** The setup the approval bound for the run's app. */
  setupId?: string;
  /** Another account approved the request the run named. */
  approvedByAnotherAccount?: true;
  /** The program connected the app again with the setup it kept: no approval. */
  reconnect?: true;
  /** From the plan the program redeemed for that setup. */
  plan?: { signIn: { howTo: string } | null };
  result?: {
    outcome: "applied" | "failed";
    parts?: ConnectResultDetails["parts"];
    signIn?: ConnectResultDetails["signIn"];
    reportedAt: number;
  };
}

/** The setup a program kept, as a fresh plan's run compares it. */
type KeptSetup = Pick<
  ConnectionSetup,
  | "id"
  | "userId"
  | "organizationId"
  | "clientId"
  | "platform"
  | "mcpGatewayId"
  | "provider"
  | "includeSkills"
  | "pluginsDefault"
>;

type RunCache = Parameters<Parameters<typeof cacheManager.withLock>[1]>[0];

/**
 * What the page's "Choose what to include" asked for, as the run keeps it.
 * The page always names the parts it left out, even none: a run without them
 * asked for nothing, and a setup it reaches stays as it is.
 */
function pageChoices(record: RunRecord): ConnectPageChoices | null {
  if (record.exclude === undefined) return null;
  return {
    exclude: record.exclude ?? [],
    gateway: record.gateway ?? null,
    plugins: record.plugins ?? null,
  };
}

/**
 * Whether the page asked for something the kept setup does not give: a part
 * left out that the setup has, or one kept that it lacks, another gateway, or
 * other plugins. The skills and plugins picked one by one are the setup's.
 */
async function differsFromPage(
  setup: KeptSetup,
  choices: ConnectPageChoices,
): Promise<boolean> {
  const left = new Set(choices.exclude);
  // A setup routes its models through the proxy when it has a provider, and
  // gives the tools of the MCP gateway when it names one.
  if (left.has("proxy") === (setup.provider !== null)) return true;
  if (left.has("tools") === (setup.mcpGatewayId !== null)) return true;
  if (left.has("skills") === setup.includeSkills) return true;
  // The page names the gateway by its id or its slug.
  if (
    !left.has("tools") &&
    choices.gateway !== null &&
    choices.gateway !== setup.mcpGatewayId &&
    (await AgentModel.resolveIdFromIdOrSlug(choices.gateway)) !==
      setup.mcpGatewayId
  ) {
    return true;
  }
  // null: the setup gives every plugin on offer.
  const pluginIds = setup.pluginsDefault
    ? null
    : ((await ConnectionSetupModel.getPluginIdsBySetup([setup.id])).get(
        setup.id,
      ) ?? []);
  if (left.has("plugins")) return pluginIds === null || pluginIds.length > 0;
  if (choices.plugins === null) return pluginIds !== null;
  if (pluginIds === null) return true;
  const kept = await PluginModel.findApprovedByIds({
    ids: pluginIds,
    organizationId: setup.organizationId,
  });
  const asked = new Set(choices.plugins);
  return (
    kept.length !== asked.size ||
    kept.some((plugin) => !asked.has(plugin.pluginSlug))
  );
}

function runKey(runHash: string): AllowedCacheKey {
  return `${CacheKey.ClientConnection}-run-${runHash}`;
}

function runOfSetupKey(setupId: string): AllowedCacheKey {
  return `${CacheKey.ClientConnection}-run-of-setup-${setupId}`;
}

/** Reads and writes a run under its lock, so that no change is lost. */
async function withRun<T>(
  runHash: string,
  update: (
    record: RunRecord | undefined,
    save: (next: RunRecord) => Promise<void>,
    cache: RunCache,
  ) => Promise<T>,
): Promise<T> {
  const key = runKey(runHash);
  return cacheManager.withLock(key, async (cache) => {
    const record = await cache.get<RunRecord>(key);
    return update(
      record,
      async (next) => {
        const ttl = next.keepUntil - Date.now();
        if (ttl > 0) await cache.set(key, next, ttl);
      },
      cache,
    );
  });
}

function currentState(record: RunRecord, now = Date.now()): ConnectRunState {
  switch (record.state) {
    case "waiting":
      return now > record.takeBy ? "expired" : "waiting";
    case "taken":
      return now > (record.takenAt ?? record.takeBy) + START_WINDOW_MS
        ? "expired"
        : "taken";
    case "approval":
      return record.approval && now > record.approval.expiresAt
        ? "expired"
        : "approval";
    default:
      return record.state;
  }
}

function view(record: RunRecord): ConnectRun {
  const state = currentState(record);
  return {
    state,
    clientId: record.clientId,
    expiresAt: new Date(record.takeBy).toISOString(),
    ...(state === "approval" && record.approval
      ? {
          approval: {
            expiresAt: new Date(record.approval.expiresAt).toISOString(),
          },
        }
      : {}),
    ...(record.approvedByAnotherAccount
      ? { approvedByAnotherAccount: true }
      : {}),
    ...(record.reconnect ? { reconnect: true } : {}),
    ...(record.plan ? { plan: record.plan } : {}),
    ...(record.result
      ? {
          result: {
            clientId: record.clientId,
            outcome: record.result.outcome,
            ...(record.result.parts ? { parts: record.result.parts } : {}),
            ...(record.result.signIn ? { signIn: record.result.signIn } : {}),
            reportedAt: new Date(record.result.reportedAt).toISOString(),
          },
        }
      : {}),
  };
}

function unavailable(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  return new ApiError(503, CACHE_UNAVAILABLE);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
