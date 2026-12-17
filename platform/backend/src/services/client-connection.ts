import { randomBytes } from "node:crypto";
import { takesPlugins } from "@archestra/shared/connect-defaults";
import {
  type ConnectSetupPart,
  INSTALLER_CLIENT_LABELS,
} from "@archestra/shared/connection-setup";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
import { withDbTransaction } from "@/database";
import logger from "@/logging";
import ConnectionSetupModel from "@/models/connection-setup";
import OrganizationModel from "@/models/organization";
import PluginModel from "@/models/plugin";
import UserModel from "@/models/user";
import { CONNECT_PLAN_BUILDERS } from "@/services/agent-connection-setup/plans";
import {
  archestraCliGrantOrganizationId,
  issueArchestraCliGrantForSetups,
} from "@/services/archestra-cli-grant";
import { reviewConnectClients } from "@/services/client-connection-previous";
import { clientConnectionRunService } from "@/services/client-connection-run";
import {
  connectTicket,
  sha256Hex,
  singleAppTicket,
  ticketRecord,
} from "@/services/connect-tickets";
import { createConnectionSetup } from "@/services/connection-setup-create";
import {
  defaultConnectionSetupBody,
  type ConnectPageChoices as SetupChoices,
} from "@/services/connection-setup-defaults";
import { ApiError } from "@/types";
import type {
  BatchClientConnectionStart,
  BoundConnectClient,
  ClientConnectionReview,
  ConnectClientMode,
  ConnectPageChoices,
} from "@/types/client-connection";
import type {
  ConnectionSetup,
  ConnectionSetupClientId,
  ConnectionSetupPlatform,
} from "@/types/connection-setup";

/**
 * Browser approval of a client connection. The Node installer starts a
 * request for one app; `archestra connect` starts one for several apps of one
 * computer (a batch). The user approves in the browser, binding a setup they
 * prepared to each app's ticket; the terminal polls, redeems one CLI grant,
 * then redeems each ticket with the grant's connect token. See
 * `routes/client-connection/README.md`.
 */
class ClientConnectionService {
  async start(params: SingleStart | BatchClientConnectionStart) {
    if ("clients" in params) return this.startBatch(params);
    const id = randomBytes(24).toString("hex");
    const deviceCode = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + TTL;
    const pending: SinglePending = {
      ...params,
      id,
      expiresAt,
      pollHash: sha256Hex(deviceCode),
      ...ticketRecord(singleAppTicket(deviceCode)),
    };
    await cacheManager.set(pendingKey(id), pending, TTL);
    await cacheManager.set(
      pollKey(pending.pollHash),
      { status: "pending", expiresAt } satisfies SinglePollState,
      TTL,
    );
    return {
      id,
      deviceCode,
      userCode: userCode(id),
      expiresAt: new Date(expiresAt).toISOString(),
      interval: POLL_INTERVAL_SECONDS,
      verificationPath: `/connection?clientId=${params.clientId}&platform=${params.platform}&connectRequest=${id}`,
    };
  }

  async get(params: {
    id: string;
    /** Who reviews; read only for a batch request, once the request is found. */
    viewer: () => Viewer;
  }) {
    const pending = await readConnectionState<Pending>(pendingKey(params.id));
    if (!pending || pending.expiresAt <= Date.now()) throw requestGone();
    return this.review(pending, params.viewer);
  }

  async decide(params: {
    id: string;
    setupId?: string;
    /** A batch approval: the setup of each app to bind, a subset of the request's apps. */
    setups?: Array<{ clientId: ConnectionSetupClientId; setupId: string }>;
    /** The approval of a sign-in: the server builds each app's setup. */
    signIn?: {
      user: { id: string; email: string };
      /** The origin the approving browser is on. */
      pageOrigin: string | null;
    };
    userId: string;
    organizationId: string;
  }) {
    // Consuming the browser request serializes competing approvals and denials across replicas.
    const pending = await takeConnectionState<Pending>(pendingKey(params.id));
    if (!pending || pending.expiresAt <= Date.now()) throw requestGone();
    if (
      (pending.kind === "batch" && pending.signIn === true) !== !!params.signIn
    ) {
      if (params.signIn || params.setups || params.setupId) {
        await restorePending(pending);
        throw new ApiError(
          400,
          params.signIn
            ? "This request is for apps. Approve the setup of each app."
            : "This request is a sign-in. Approve the sign-in.",
        );
      }
    }
    if (pending.kind === "batch" && params.signIn) {
      let setups: Array<{ clientId: ConnectionSetupClientId; setupId: string }>;
      try {
        setups = await buildSignInSetups({
          pending,
          user: params.signIn.user,
          organizationId: params.organizationId,
          pageOrigin: params.signIn.pageOrigin,
        });
      } catch (error) {
        await restorePending(pending);
        throw error instanceof ApiError ? error : unavailable(error);
      }
      if (setups.length === 0) {
        await restorePending(pending);
        throw new ApiError(400, NOTHING_TO_SET_UP);
      }
      return this.decideBatch(pending, { ...params, setups });
    }
    if (pending.kind === "batch") return this.decideBatch(pending, params);
    if (params.setups) {
      await restorePending(pending);
      throw new ApiError(
        400,
        "This request is for one app. Approve its setup.",
      );
    }
    let approved = false;
    if (params.setupId) {
      try {
        approved = await ConnectionSetupModel.bindClientConnection({
          setupId: params.setupId,
          userId: params.userId,
          organizationId: params.organizationId,
          clientId: pending.clientId,
          platform: pending.platform,
          tokenHash: pending.tokenHash,
          tokenStart: pending.tokenStart,
          expiresAt: new Date(pending.expiresAt),
          deviceName: pending.deviceName,
        });
      } catch (error) {
        await restorePending(pending);
        throw unavailable(error);
      }
    }
    try {
      await publishPoll(pending, { status: approved ? "approved" : "denied" });
    } catch (error) {
      if (approved) {
        // The bound ticket is durable; polling can recover without a new approval.
        return {
          status: "approved" as const,
          clientId: pending.clientId,
          platform: pending.platform,
        };
      }
      await restorePending(pending);
      throw unavailable(error);
    }
    if (params.setupId && !approved) throw new ApiError(400, BIND_REFUSED);
    return {
      status: approved ? ("approved" as const) : ("denied" as const),
      clientId: pending.clientId,
      platform: pending.platform,
    };
  }

  async poll(deviceCode: string): Promise<{
    status: "pending" | "approved" | "denied" | "expired";
    clients?: BoundConnectClient[];
  }> {
    const key = pollKey(sha256Hex(deviceCode));
    const state = await readConnectionState<PollState>(key);
    if (!state || state.expiresAt <= Date.now()) return { status: "expired" };
    if ("tokens" in state) return pollBatch(key, state);
    if (state.status !== "pending") return { status: state.status };
    if (!(await durableApproval(deviceCode))) return { status: "pending" };
    try {
      await cacheManager.set(
        key,
        { status: "approved", expiresAt: state.expiresAt },
        Math.max(1, state.expiresAt - Date.now()),
      );
    } catch (error) {
      if (error instanceof ApiError) throw error;
    }
    return { status: "approved" };
  }

  /** Redeem one browser approval for the CLI's only long-lived grant. */
  async redeemGrant(deviceCode: string, current?: string) {
    const state = await readConnectionState<PollState>(
      pollKey(sha256Hex(deviceCode)),
    );
    if (!state || state.expiresAt <= Date.now() || state.status === "denied") {
      throw requestGone();
    }

    let setups: ConnectionSetup[];
    if ("tokens" in state) {
      const boundClientIds = state.bound?.map(({ clientId }) => clientId);
      const hashes = Object.entries(state.tokens).flatMap(
        ([clientId, tokenHash]) =>
          boundClientIds &&
          !boundClientIds.includes(clientId as ConnectionSetupClientId)
            ? []
            : [tokenHash],
      );
      setups = await ConnectionSetupModel.findBoundRowsByTokenHashes(hashes);
      if (boundClientIds && setups.length !== boundClientIds.length) {
        throw grantNotApproved();
      }
    } else {
      const setup = await ConnectionSetupModel.findByToken(
        singleAppTicket(deviceCode),
      );
      setups = setup ? [setup] : [];
    }
    if (setups.length === 0) throw grantNotApproved();
    if (
      setups.some(
        (setup) =>
          setup.revokedAt ||
          setup.consumedAt ||
          setup.oauthGrantId ||
          setup.expiresAt <= new Date(),
      )
    ) {
      throw requestGone();
    }
    return issueArchestraCliGrantForSetups(setups, current);
  }

  /**
   * The setups of a signed-in program's apps, built on the server and kept
   * for its CLI grant as redeemed on `deviceName`: the program connects them
   * with no approval, through the fresh plan of each
   * (`POST /api/client-connections/refresh`). `run`: the Connect page's
   * click the program took; its choices make the setup of its app.
   */
  async prepareForGrant(params: {
    grant: { grantId: string; userId: string };
    clients: BatchClientConnectionStart["clients"];
    platform: ConnectionSetupPlatform;
    deviceName: string | null;
    run: string | null;
    /** The origin the program reached this deployment on. */
    origin: string;
  }): Promise<{
    setups: Array<{ clientId: ConnectionSetupClientId; setupId: string }>;
    refused: Array<{ clientId: ConnectionSetupClientId; reason: string }>;
  }> {
    const organizationId = await archestraCliGrantOrganizationId(
      params.grant.grantId,
    );
    const user = await UserModel.getById(params.grant.userId);
    if (!organizationId || !user) {
      throw new ApiError(
        401,
        "Your sign-in is not valid. Run archestra login again.",
      );
    }
    const run = params.run
      ? await clientConnectionRunService.choicesOf({
          run: params.run,
          userId: user.id,
          organizationId,
          platform: params.platform,
        })
      : null;
    const choices =
      run && params.clients.some((client) => client.clientId === run.clientId)
        ? {
            clientId: run.clientId,
            choices: await pageChoices({ run, organizationId }),
          }
        : null;
    const { built, refused } = await buildSetups({
      clients: params.clients,
      platform: params.platform,
      deviceName: params.deviceName,
      user: { id: user.id, email: user.email },
      organizationId,
      pageOrigin: params.origin,
      choices,
    });
    const setups: Array<{
      clientId: ConnectionSetupClientId;
      setupId: string;
    }> = [];
    for (const setup of built) {
      const adopted = await ConnectionSetupModel.adoptForGrant({
        id: setup.setupId,
        grantId: params.grant.grantId,
        deviceName: params.deviceName,
      });
      if (adopted) setups.push(setup);
      else refused.push({ clientId: setup.clientId, reason: NOT_KEPT });
    }
    logger.info(
      {
        platform: params.platform,
        prepared: setups.map((setup) => setup.clientId),
        refused: refused.map((entry) => entry.clientId),
        fromRun: choices !== null,
      },
      "connect: the server prepared the setups of a signed-in archestra",
    );
    return { setups, refused };
  }

  /**
   * Extends one app's ticket while it is unredeemed, unrevoked and its setup
   * is less than an hour old. The ticket itself does not change.
   */
  async reissue(params: {
    deviceCode: string;
    clientId: ConnectionSetupClientId;
  }): Promise<{ expiresAt: string }> {
    const { tokenHash } = ticketRecord(connectTicket(params));
    const expiresAt = await ConnectionSetupModel.extendTicket(tokenHash);
    if (!expiresAt) {
      throw new ApiError(
        410,
        "This setup can no longer be extended. Run archestra connect again.",
      );
    }
    return { expiresAt: expiresAt.toISOString() };
  }

  private async startBatch(params: BatchClientConnectionStart) {
    const withoutPlan = params.clients.find(
      (client) => !CONNECT_PLAN_BUILDERS[client.clientId],
    );
    if (withoutPlan) {
      throw new ApiError(
        400,
        `archestra cannot set up ${INSTALLER_CLIENT_LABELS[withoutPlan.clientId]} from the terminal yet. Use the Connect page for it.`,
      );
    }
    const id = randomBytes(24).toString("hex");
    const deviceCode = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + TTL;
    // The Connect page follows this approval when the program names its run.
    const linked = params.run
      ? await clientConnectionRunService.linkApproval({
          run: params.run,
          requestId: id,
          clientIds: params.clients.map((client) => client.clientId),
          platform: params.platform,
          expiresAt,
        })
      : null;
    const tokens = Object.fromEntries(
      params.clients.map((client) => [
        client.clientId,
        ticketRecord(connectTicket({ deviceCode, clientId: client.clientId })),
      ]),
    );
    const pending: BatchPending = {
      id,
      kind: "batch",
      clients: params.clients,
      platform: params.platform,
      deviceName: params.deviceName,
      expiresAt,
      pollHash: sha256Hex(deviceCode),
      tokens,
      ...(linked ? { runHash: linked.runHash } : {}),
      ...(linked?.choices
        ? { fromPage: { clientId: linked.clientId, choices: linked.choices } }
        : {}),
      ...(params.signIn ? { signIn: true } : {}),
    };
    await cacheManager.set(pendingKey(id), pending, TTL);
    await cacheManager.set(
      pollKey(pending.pollHash),
      {
        status: "pending",
        expiresAt,
        tokens: Object.fromEntries(
          Object.entries(tokens).map(([clientId, token]) => [
            clientId,
            token.tokenHash,
          ]),
        ),
      } satisfies BatchPollState,
      TTL,
    );
    return {
      id,
      deviceCode,
      userCode: userCode(id),
      expiresAt: new Date(expiresAt).toISOString(),
      interval: POLL_INTERVAL_SECONDS,
      verificationPath: `/connection?platform=${params.platform}&connectRequest=${id}`,
      fromPage: Boolean(linked?.choices),
    };
  }

  /**
   * Binds the setup of each approved app in one transaction: one setup that
   * does not match rolls every bind back. Unlike a single-app request, a
   * failed bind puts the request back without answering the terminal, so the
   * user can fix the row and approve again.
   */
  private async decideBatch(
    pending: BatchPending,
    params: {
      setupId?: string;
      setups?: Array<{ clientId: ConnectionSetupClientId; setupId: string }>;
      userId: string;
      organizationId: string;
    },
  ) {
    const requested = pending.clients.map((client) => client.clientId);
    const answer = (status: "approved" | "denied", clientIds = requested) => ({
      status,
      clientId: requested[0],
      platform: pending.platform,
      clientIds,
    });
    if (params.setupId) {
      await restorePending(pending);
      throw new ApiError(
        400,
        "This request is for several apps. Approve the setup of each app.",
      );
    }
    if (!params.setups) {
      try {
        await publishPoll(pending, { status: "denied" });
      } catch (error) {
        await restorePending(pending);
        throw unavailable(error);
      }
      await followRun(pending, params.userId, null);
      return answer("denied");
    }

    const setups = params.setups;
    const clientIds = setups.map((setup) => setup.clientId);
    if (
      new Set(clientIds).size !== clientIds.length ||
      clientIds.some((clientId) => !requested.includes(clientId))
    ) {
      await restorePending(pending);
      throw new ApiError(
        400,
        "Approve only the apps this request lists, each once.",
      );
    }
    try {
      await withDbTransaction(async (tx) => {
        for (const { clientId, setupId } of setups) {
          const token = pending.tokens[clientId];
          if (!token) throw new BindRefused();
          const bound = await ConnectionSetupModel.bindClientConnection({
            setupId,
            userId: params.userId,
            organizationId: params.organizationId,
            clientId,
            platform: pending.platform,
            tokenHash: token.tokenHash,
            tokenStart: token.tokenStart,
            expiresAt: new Date(pending.expiresAt),
            deviceName: pending.deviceName,
            tx,
          });
          if (!bound) throw new BindRefused();
        }
      });
    } catch (error) {
      await restorePending(pending);
      if (error instanceof BindRefused) {
        throw new ApiError(400, BATCH_BIND_REFUSED);
      }
      throw unavailable(error);
    }
    const expiresAt = new Date(pending.expiresAt).toISOString();
    try {
      await publishPoll(pending, {
        status: "approved",
        bound: clientIds.map((clientId) => ({ clientId, expiresAt })),
      });
    } catch {
      // The bound tickets are durable; polling recovers them from the setups.
    }
    await followRun(pending, params.userId, setups);
    return answer("approved", clientIds);
  }

  private async review(
    pending: Pending,
    viewer: () => Viewer,
  ): Promise<ClientConnectionReview> {
    const common = {
      id: pending.id,
      platform: pending.platform,
      deviceName: pending.deviceName ?? null,
      userCode: userCode(pending.id),
      expiresAt: new Date(pending.expiresAt).toISOString(),
    };
    if (pending.kind !== "batch") {
      return {
        ...common,
        clientId: pending.clientId,
        exclude: pending.exclude ?? [],
        gateway: pending.gateway ?? null,
        plugins: pending.plugins ?? null,
        kind: "single",
        signIn: false,
        clients: [
          {
            clientId: pending.clientId,
            mode: "new",
            previous: null,
            // The page's choices are the request's own, above.
            fromPage: null,
            revokedInArchestra: false,
          },
        ],
      };
    }
    return {
      ...common,
      clientId: pending.clients[0].clientId,
      exclude: [],
      gateway: null,
      plugins: null,
      kind: "batch",
      signIn: pending.signIn === true,
      clients: (
        await reviewConnectClients({
          clients: pending.clients,
          deviceName: pending.deviceName ?? null,
          ...viewer(),
        })
      ).map((client) => {
        if (pending.fromPage?.clientId === client.clientId) {
          return { ...client, fromPage: pending.fromPage.choices };
        }
        const exclude = pending.clients.find(
          (asked) => asked.clientId === client.clientId,
        )?.exclude;
        return exclude ? { ...client, fromProgram: { exclude } } : client;
      }),
    };
  }
}

export const clientConnectionService = new ClientConnectionService();

// === Internal helpers

const TTL = 10 * 60 * 1000;
const POLL_INTERVAL_SECONDS = 3;
const CACHE_UNAVAILABLE =
  "Connection status is temporarily unavailable. Retry this request. Do not start a new installer.";
const BIND_REFUSED =
  "The setup must be unused, belong to you, and match the requested client and operating system. Start the installer again.";
/** The request stays open after a refused batch bind, so the person can approve again. */
const BATCH_BIND_REFUSED =
  "Each setup must be unused, belong to you, and match its app and operating system. Check the apps, then approve again.";

interface SingleStart {
  clientId: ConnectionSetupClientId;
  platform: ConnectionSetupPlatform;
  exclude?: ConnectSetupPart[];
  gateway?: string;
  plugins?: string[];
  deviceName?: string;
}

interface SinglePending extends SingleStart {
  /** Absent on single-app requests, also on entries written before batches existed. */
  kind?: "single";
  id: string;
  expiresAt: number;
  pollHash: string;
  tokenHash: string;
  tokenStart: string;
}

interface BatchPending {
  kind: "batch";
  id: string;
  clients: Array<{
    clientId: ConnectionSetupClientId;
    mode: ConnectClientMode;
    previousSetupId?: string;
    /** The parts the program asked the row to start without. */
    exclude?: ConnectSetupPart[];
  }>;
  platform: ConnectionSetupPlatform;
  deviceName?: string;
  expiresAt: number;
  pollHash: string;
  /** Each app's derived ticket, as the setup row will store it. */
  tokens: Partial<
    Record<ConnectionSetupClientId, { tokenHash: string; tokenStart: string }>
  >;
  /** The connect run the program named, when the Connect page follows it. */
  runHash?: string;
  /** The Connect page's choices for the app of that run. */
  fromPage?: {
    clientId: ConnectionSetupClientId;
    choices: ConnectPageChoices;
  };
  /** The approval signs the program in: the server builds the setups. */
  signIn?: boolean;
}

type Pending = SinglePending | BatchPending;

interface Viewer {
  userId: string;
  organizationId: string;
}

interface SinglePollState {
  status: "pending" | "approved" | "denied";
  expiresAt: number;
}

interface BatchPollState {
  status: "pending" | "approved" | "denied";
  expiresAt: number;
  /** Each requested app's ticket hash, for recovery after a lost publication. */
  tokens: Partial<Record<ConnectionSetupClientId, string>>;
  /** The apps an approval bound. */
  bound?: BoundConnectClient[];
}

type PollState = SinglePollState | BatchPollState;

/** Thrown inside the bind transaction to roll every bind back. */
class BindRefused extends Error {}

function pendingKey(id: string): AllowedCacheKey {
  return `${CacheKey.ClientConnection}-pending-${id}`;
}

function pollKey(pollHash: string): AllowedCacheKey {
  return `${CacheKey.ClientConnection}-poll-${pollHash}`;
}

function requestGone(): ApiError {
  return new ApiError(
    410,
    "Connection request expired or already answered. Start the installer again.",
  );
}

function grantNotApproved(): ApiError {
  return new ApiError(
    409,
    "This connection is not approved yet. Finish the browser approval first.",
  );
}

async function readConnectionState<T>(
  key: AllowedCacheKey,
): Promise<T | undefined> {
  try {
    return await cacheManager.get<T>(key, { throwOnError: true });
  } catch (error) {
    throw unavailable(error);
  }
}

async function takeConnectionState<T>(
  key: AllowedCacheKey,
): Promise<T | undefined> {
  try {
    return await cacheManager.getAndDelete<T>(key, { throwOnError: true });
  } catch (error) {
    throw unavailable(error);
  }
}

function unavailable(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  return new ApiError(503, CACHE_UNAVAILABLE);
}

async function publishPoll(
  pending: Pending,
  answer: { status: "approved" | "denied"; bound?: BoundConnectClient[] },
): Promise<void> {
  const state: PollState =
    pending.kind === "batch"
      ? {
          ...answer,
          expiresAt: pending.expiresAt,
          tokens: Object.fromEntries(
            Object.entries(pending.tokens).map(([clientId, token]) => [
              clientId,
              token.tokenHash,
            ]),
          ),
        }
      : { status: answer.status, expiresAt: pending.expiresAt };
  await cacheManager.set(
    pollKey(pending.pollHash),
    state,
    Math.max(1, pending.expiresAt - Date.now()),
  );
}

async function restorePending(pending: Pending): Promise<void> {
  const ttl = pending.expiresAt - Date.now();
  if (ttl <= 0) return;
  try {
    await cacheManager.set(pendingKey(pending.id), pending, ttl);
  } catch {
    throw new ApiError(
      503,
      "Connection request could not be restored. Stop the installer and start again.",
    );
  }
}

async function durableApproval(deviceCode: string): Promise<boolean> {
  try {
    const bound = await ConnectionSetupModel.findByToken(
      singleAppTicket(deviceCode),
    );
    return Boolean(bound && new Date(bound.expiresAt).getTime() > Date.now());
  } catch (error) {
    throw unavailable(error);
  }
}

/**
 * A batch request's poll answer. An approval whose publication was lost is
 * recovered from the setups the approval bound.
 */
async function pollBatch(
  key: AllowedCacheKey,
  state: BatchPollState,
): Promise<{
  status: "pending" | "approved" | "denied";
  clients?: BoundConnectClient[];
}> {
  if (state.status === "denied") return { status: "denied" };
  if (state.status === "approved") {
    return { status: "approved", clients: state.bound ?? [] };
  }
  let bound: BoundConnectClient[];
  try {
    const rows = await ConnectionSetupModel.findBoundByTokenHashes(
      Object.values(state.tokens),
    );
    const byHash = new Map(rows.map((row) => [row.tokenHash, row.expiresAt]));
    bound = Object.entries(state.tokens).flatMap(([clientId, tokenHash]) => {
      const expiresAt = byHash.get(tokenHash);
      return expiresAt
        ? [
            {
              clientId: clientId as ConnectionSetupClientId,
              expiresAt: new Date(expiresAt).toISOString(),
            },
          ]
        : [];
    });
  } catch (error) {
    throw unavailable(error);
  }
  if (bound.length === 0) return { status: "pending" };
  try {
    await cacheManager.set(
      key,
      { ...state, status: "approved", bound } satisfies BatchPollState,
      Math.max(1, state.expiresAt - Date.now()),
    );
  } catch (error) {
    if (error instanceof ApiError) throw error;
  }
  return { status: "approved", clients: bound };
}

/** Tells the request's connect run, if any, how the approval went. */
async function followRun(
  pending: BatchPending,
  userId: string,
  bound: Array<{ clientId: ConnectionSetupClientId; setupId: string }> | null,
): Promise<void> {
  if (!pending.runHash) return;
  await clientConnectionRunService.recordDecision({
    runHash: pending.runHash,
    userId,
    bound,
  });
}

/** The short code the user compares between the terminal and the browser. */
function userCode(id: string): string {
  return `${id.slice(0, 4)}-${id.slice(4, 8)}`.toUpperCase();
}

const NOTHING_TO_SET_UP =
  "There is nothing to set up for the apps on that computer. Ask your admin to turn on the MCP gateway, the LLM Proxy or skills for connections.";

/**
 * The setups of a sign-in's apps, built on the server: each app the page
 * would show starts from its earlier setup on that computer, else from the
 * Connect page's defaults. An app with nothing offered, or whose setup is
 * refused, is left out: the program reports it as not connected.
 */
async function buildSignInSetups(params: {
  pending: BatchPending;
  user: { id: string; email: string };
  organizationId: string;
  pageOrigin: string | null;
}): Promise<Array<{ clientId: ConnectionSetupClientId; setupId: string }>> {
  const { pending } = params;
  const { built } = await buildSetups({
    clients: pending.clients,
    platform: pending.platform,
    deviceName: pending.deviceName ?? null,
    user: params.user,
    organizationId: params.organizationId,
    pageOrigin: params.pageOrigin,
    choices: null,
  });
  return built;
}

/**
 * Builds the setup of each app on the server, for the signed-in person: from
 * the Connect page's `choices` for the app they name, else from the app's
 * earlier setup on that computer, else from the page's defaults. An app
 * connected as it is now is not set up again. `refused`: the apps with
 * nothing offered, or whose setup the checks refused, and why.
 */
async function buildSetups(params: {
  clients: BatchClientConnectionStart["clients"];
  platform: ConnectionSetupPlatform;
  deviceName: string | null;
  user: { id: string; email: string };
  organizationId: string;
  pageOrigin: string | null;
  choices: {
    clientId: ConnectionSetupClientId;
    choices: SetupChoices;
  } | null;
}): Promise<{
  built: Array<{ clientId: ConnectionSetupClientId; setupId: string }>;
  refused: Array<{ clientId: ConnectionSetupClientId; reason: string }>;
}> {
  const { user, organizationId } = params;
  const organization = await OrganizationModel.getById(organizationId);
  if (!organization) throw new ApiError(404, "Organization not found");
  const reviewed = await reviewConnectClients({
    clients: params.clients,
    deviceName: params.deviceName,
    userId: user.id,
    organizationId,
  });
  const built: Array<{ clientId: ConnectionSetupClientId; setupId: string }> =
    [];
  const refused: Array<{ clientId: ConnectionSetupClientId; reason: string }> =
    [];
  for (const client of reviewed) {
    const picked =
      params.choices?.clientId === client.clientId
        ? params.choices.choices
        : null;
    // The parts the program asked for this app (`archestra parts`).
    const programExclude =
      params.clients.find((asked) => asked.clientId === client.clientId)
        ?.exclude ?? null;
    // As the page: an app connected as it is now is not set up again,
    // unless the program asks for other parts.
    if (
      !picked &&
      !programExclude &&
      client.mode === "current" &&
      !client.revokedInArchestra
    ) {
      continue;
    }
    const body = await defaultConnectionSetupBody({
      clientId: client.clientId,
      platform: params.platform,
      previous: client.previous,
      choices: picked,
      programExclude,
      organization,
      userId: user.id,
      pageOrigin: params.pageOrigin,
    });
    if (!body) {
      refused.push({ clientId: client.clientId, reason: NOTHING_OFFERED });
      continue;
    }
    try {
      const { setup } = await createConnectionSetup({
        body,
        organizationId,
        user,
        requestOrigin: params.pageOrigin ?? undefined,
      });
      built.push({ clientId: client.clientId, setupId: setup.id });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      logger.info(
        { clientId: client.clientId, reason: error.message },
        "connect: the server left out an app whose setup was refused",
      );
      refused.push({ clientId: client.clientId, reason: error.message });
    }
  }
  return { built, refused };
}

const NOTHING_OFFERED =
  "This app has nothing to set up. Ask your admin to turn on the MCP gateway, the LLM Proxy or skills for connections.";

const NOT_KEPT = "The setup could not be kept for this sign-in. Try again.";

/** The run's choices, with its gateway and plugins as ids. */
async function pageChoices(params: {
  run: {
    clientId: ConnectionSetupClientId;
    gateway?: string;
    plugins?: string[];
    exclude?: ConnectSetupPart[];
  };
  organizationId: string;
}): Promise<SetupChoices> {
  const { run } = params;
  return {
    // The page sends the gateway's id; a slug falls back to the default.
    gatewayId: run.gateway && isUuid(run.gateway) ? run.gateway : null,
    exclude: run.exclude ?? [],
    pluginIds:
      run.plugins && takesPlugins(run.clientId)
        ? await PluginModel.findIdsBySlugs({
            organizationId: params.organizationId,
            clientType: run.clientId,
            slugs: run.plugins,
          })
        : null,
  };
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  );
}
