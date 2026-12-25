import { randomBytes } from "node:crypto";
import {
  type ConnectSetupPart,
  INSTALLER_CLIENT_LABELS,
} from "@archestra/shared/connection-setup";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
import { withDbTransaction } from "@/database";
import logger from "@/logging";
import AuditLogModel from "@/models/audit-log";
import ConnectionSetupModel from "@/models/connection-setup";
import OrganizationModel from "@/models/organization";
import UserModel from "@/models/user";
import { reportAuditWriteFailure } from "@/observability/metrics/audit";
import { CONNECT_PLAN_BUILDERS } from "@/services/agent-connection-setup/plans";
import {
  archestraCliGrantOrganizationId,
  issueArchestraCliGrant,
  issueArchestraCliGrantForSetups,
} from "@/services/archestra-cli-grant";
import { cliSetupCodeService } from "@/services/cli-setup-code";
import { reviewConnectClients } from "@/services/client-connection-previous";
import {
  connectTicket,
  sha256Hex,
  singleAppTicket,
  ticketRecord,
} from "@/services/connect-tickets";
import { createConnectionSetup } from "@/services/connection-setup-create";
import { defaultConnectionSetupBody } from "@/services/connection-setup-defaults";
import {
  deniedRedirect,
  type ExchangeRecord,
  exchangeAuthorizationCode,
  exchangeRecord,
  issueAuthorizationCode,
  type LoopbackRedirect,
  newRequestSecret,
} from "@/services/loopback-sign-in";
import { ApiError } from "@/types";
import type {
  BatchClientConnectionStart,
  BoundConnectClient,
  ClientConnectionReview,
  ConnectClientMode,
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
 * prepared to each app's ticket; the browser takes an authorization code to
 * the program's loopback address (`services/loopback-sign-in.ts`), and the
 * program exchanges it for the request's secret, redeems one CLI grant, then
 * redeems each ticket with the grant's connect token. With the setup code of
 * a login command copied from Archestra, a sign-in is approved at its start.
 * See `routes/client-connection/README.md`.
 */
class ClientConnectionService {
  async start(
    params: (SingleStart | BatchClientConnectionStart) & LoopbackRedirect,
    /** The origin the program reached this deployment on. */
    origin?: string,
    /** The program's request: its address, and what an audit row names. */
    requester?: Requester,
  ): Promise<StartAnswer> {
    if ("clients" in params)
      return this.startBatch(params, origin ?? null, requester ?? null);
    const id = randomBytes(24).toString("hex");
    const secret = newRequestSecret();
    const { deviceCode } = secret;
    const expiresAt = Date.now() + TTL;
    const { redirectUri, codeChallenge, state, ...start } = params;
    const redirect = { redirectUri, codeChallenge, state };
    const pending: SinglePending = {
      ...start,
      id,
      expiresAt,
      pollHash: sha256Hex(deviceCode),
      redirect,
      exchange: exchangeRecord(secret, redirect),
      startIp: requester?.ip ?? null,
      ...ticketRecord(singleAppTicket(deviceCode)),
    };
    await writeConnectionState(pendingKey(id), pending, TTL);
    await writeConnectionState(
      pollKey(pending.pollHash),
      { status: "pending", expiresAt } satisfies SinglePollState,
      TTL,
    );
    return {
      id,
      exchangeKey: secret.exchangeKey,
      expiresAt: new Date(expiresAt).toISOString(),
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

  /**
   * The person's answer. `redirectTo`: where the browser takes it to the
   * program, with an authorization code on approval.
   */
  async decide(params: DecideParams) {
    // Consuming the browser request serializes competing approvals and denials across replicas.
    const pending = await takeConnectionState<Pending>(pendingKey(params.id));
    if (!pending || pending.expiresAt <= Date.now()) throw requestGone();
    // An approval's code is issued before anything is bound: when the cache
    // cannot keep it, the request goes back as it was and the person can
    // approve again. A code of an approval that then fails is never handed
    // out, and its exchange finds no approval.
    let approvedTo: string | null = null;
    if (params.signIn || params.setups || params.setupId) {
      try {
        approvedTo = await issueAuthorizationCode({
          keyOf: codeKey,
          redirect: pending.redirect,
          exchange: pending.exchange,
          extra: { pollHash: pending.pollHash } satisfies CodeExtra,
          requestExpiresAt: pending.expiresAt,
        });
      } catch (error) {
        await restorePending(pending);
        throw unavailable(error);
      }
    }
    const result = await this.answerTaken(pending, params);
    const redirectTo =
      result.status === "approved" && approvedTo
        ? approvedTo
        : deniedRedirect(pending.redirect);
    return { ...result, redirectTo };
  }

  /**
   * The program's exchange of the authorization code the browser brought
   * it: the request's secret (`deviceCode`) and what the approval bound.
   * Single use.
   */
  async exchange(params: {
    code: string;
    codeVerifier: string;
    exchangeKey: string;
  }): Promise<{
    status: "approved";
    deviceCode: string;
    clients?: BoundConnectClient[];
  }> {
    const { deviceCode } = await exchangeAuthorizationCode<CodeExtra>({
      ...params,
      keyOf: codeKey,
      refusal: CODE_REFUSED,
      unavailable: CACHE_UNAVAILABLE,
    });
    const polled = await this.poll(deviceCode);
    if (polled.status !== "approved") throw new ApiError(400, CODE_REFUSED);
    return {
      status: "approved",
      deviceCode,
      ...(polled.clients ? { clients: polled.clients } : {}),
    };
  }

  private async answerTaken(
    pending: Pending,
    params: DecideParams,
  ): Promise<{
    status: "approved" | "denied";
    clientId: ConnectionSetupClientId;
    platform: ConnectionSetupPlatform;
    clientIds?: ConnectionSetupClientId[];
  }> {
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
      // A sign-in with nothing to set up still signs the computer in: its
      // grant is the one login of the program there (the MCP bridge, the
      // uploads), with no app setup.
      return this.decideBatch(pending, {
        ...params,
        setups,
        signedIn: {
          userId: params.userId,
          organizationId: params.organizationId,
          deviceName: pending.deviceName ?? null,
          platform: pending.platform,
        },
      });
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

  /** The state of a request, by its secret. */
  private async poll(deviceCode: string): Promise<{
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

  /**
   * Redeems one approval for the CLI's only long-lived grant. An approved
   * sign-in is redeemed once, for its person, also with no setup; an approval
   * of apps for the person of its setups.
   */
  async redeemGrant(
    deviceCode: string,
    current?: string,
    lifetimeSeconds?: number,
  ) {
    const key = pollKey(sha256Hex(deviceCode));
    const state = await readConnectionState<PollState>(key);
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
    const signedIn =
      "tokens" in state && state.status === "approved"
        ? state.signedIn
        : undefined;
    if (setups.length === 0 && !signedIn) throw grantNotApproved();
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
    if (!signedIn) {
      return issueArchestraCliGrantForSetups(setups, current, lifetimeSeconds);
    }

    // Taking the state makes the redemption single-use across backend copies;
    // it is put back, marked redeemed, for the plans that follow.
    const taken = await takeConnectionState<BatchPollState>(key);
    if (!taken || taken.redeemed) {
      if (taken) await writeBack(key, taken);
      throw requestGone();
    }
    try {
      const granted = await issueArchestraCliGrant({
        ...signedIn,
        setups,
        current,
        lifetimeSeconds,
      });
      await writeBack(key, { ...taken, redeemed: true });
      return granted;
    } catch (error) {
      await writeBack(key, taken);
      throw error;
    }
  }

  /**
   * The setups of a signed-in program's apps, built on the server and kept
   * for its CLI grant as redeemed on `deviceName`: the program connects them
   * with no approval, through the fresh plan of each
   * (`POST /api/client-connections/refresh`).
   */
  async prepareForGrant(params: {
    grant: { grantId: string; userId: string };
    clients: BatchClientConnectionStart["clients"];
    platform: ConnectionSetupPlatform;
    deviceName: string | null;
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
    const { built, refused } = await buildSetups({
      clients: params.clients,
      platform: params.platform,
      deviceName: params.deviceName,
      user: { id: user.id, email: user.email },
      organizationId,
      pageOrigin: params.origin,
      approved: false,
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

  private async startBatch(
    params: BatchClientConnectionStart & LoopbackRedirect,
    origin: string | null,
    requester: Requester | null,
  ): Promise<StartAnswer> {
    const withoutPlan = params.clients.find(
      (client) => !CONNECT_PLAN_BUILDERS[client.clientId],
    );
    if (withoutPlan) {
      throw new ApiError(
        400,
        `archestra cannot set up ${INSTALLER_CLIENT_LABELS[withoutPlan.clientId]} from the terminal yet. Use the Connect page for it.`,
      );
    }
    if (params.clients.length === 0 && !params.signIn) {
      throw new ApiError(400, "Name at least one app to connect.");
    }
    if (params.setupCode && !params.signIn) {
      throw new ApiError(400, "A setup code is only for a sign-in.");
    }
    // A setup code is the person's approval: it is used before anything
    // else, so a second start with it fails.
    const owner = params.setupCode
      ? await cliSetupCodeService.use({
          setupCode: params.setupCode,
          expired: setupCodeExpired(),
        })
      : null;
    const id = randomBytes(24).toString("hex");
    const secret = newRequestSecret();
    const { deviceCode } = secret;
    const expiresAt = Date.now() + TTL;
    const tokens = Object.fromEntries(
      params.clients.map((client) => [
        client.clientId,
        ticketRecord(connectTicket({ deviceCode, clientId: client.clientId })),
      ]),
    );
    const redirect: LoopbackRedirect = {
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
    };
    const pending: BatchPending = {
      id,
      kind: "batch",
      clients: params.clients,
      platform: params.platform,
      deviceName: params.deviceName,
      expiresAt,
      pollHash: sha256Hex(deviceCode),
      tokens,
      redirect,
      exchange: exchangeRecord(secret, redirect),
      startIp: requester?.ip ?? null,
      ...(params.signIn ? { signIn: true } : {}),
    };
    await writeConnectionState(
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
    if (owner)
      return this.signInWithSetupCode({
        pending,
        deviceCode,
        owner,
        origin,
        requester,
      });
    await writeConnectionState(pendingKey(id), pending, TTL);
    return {
      id,
      exchangeKey: secret.exchangeKey,
      expiresAt: new Date(expiresAt).toISOString(),
      verificationPath: `/connection?platform=${params.platform}&connectRequest=${id}`,
    };
  }

  /**
   * Approves a sign-in at its start, for the person of its setup code, as
   * their approval in the browser would: the server builds and binds each
   * app's setup. The answer has the request's secret.
   */
  private async signInWithSetupCode(params: {
    pending: BatchPending;
    deviceCode: string;
    owner: { userId: string; organizationId: string };
    origin: string | null;
    requester: Requester | null;
  }): Promise<StartAnswer> {
    const { owner } = params;
    const user = await UserModel.getById(owner.userId);
    if (!user) throw new ApiError(410, setupCodeExpired());
    const result = await this.answerTaken(params.pending, {
      id: params.pending.id,
      signIn: {
        user: { id: user.id, email: user.email },
        pageOrigin: params.origin,
      },
      userId: user.id,
      organizationId: owner.organizationId,
    });
    const polled = await this.poll(params.deviceCode);
    if (result.status !== "approved" || polled.status !== "approved") {
      throw new ApiError(
        400,
        "The sign-in did not finish. Run the command again, or run archestra login.",
      );
    }
    logger.info(
      {
        platform: params.pending.platform,
        clientIds: result.clientIds ?? [],
      },
      "connect: a setup code signed archestra in",
    );
    // No one approved in the browser, so the start itself carries the audit
    // signal of the sign-in, as the approval does for the browser's.
    await AuditLogModel.create({
      organizationId: owner.organizationId,
      actorId: user.id,
      actorType: "user",
      actorName: user.name,
      actorEmail: user.email,
      action: "clientConnection.updated",
      outcome: "success",
      resourceType: "clientConnection",
      resourceId: params.pending.id,
      resourceName: params.pending.deviceName ?? null,
      before: null,
      after: {
        status: "approved",
        via: "setupCode",
        clientIds: result.clientIds ?? [],
        platform: params.pending.platform,
        deviceName: params.pending.deviceName ?? null,
      },
      httpMethod: params.requester?.method ?? "POST",
      httpPath: params.requester?.path ?? "/api/client-connections",
      httpRoute: params.requester?.route ?? "/api/client-connections",
      httpStatus: 200,
      requestId: params.requester?.requestId ?? null,
      sourceIp: params.requester?.ip ?? null,
      userAgent: params.requester?.userAgent ?? null,
      occurredAt: new Date(),
    }).catch((err) => {
      logger.error({ err }, "audit: failed to write audit log row");
      reportAuditWriteFailure({
        source: "http",
        resourceType: "clientConnection",
      });
    });
    return {
      status: "approved",
      deviceCode: params.deviceCode,
      clients: polled.clients ?? [],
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
      /** The approval is a sign-in: whom its grant is for. */
      signedIn?: SignedIn;
    },
  ) {
    const requested = pending.clients.map((client) => client.clientId);
    const answer = (status: "approved" | "denied", clientIds = requested) => ({
      status,
      clientId: requested[0] ?? null,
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
        ...(params.signedIn ? { signedIn: params.signedIn } : {}),
      });
    } catch (error) {
      // The bound tickets are durable; polling recovers them from the setups.
      // A sign-in with no setup has nothing to recover from: it is not given.
      if (params.signedIn && setups.length === 0) {
        await restorePending(pending);
        throw unavailable(error);
      }
    }
    return answer("approved", clientIds);
  }

  private async review(
    pending: Pending,
    viewer: () => Viewer,
  ): Promise<ClientConnectionReview> {
    const approverIp = viewer().ip ?? null;
    const common = {
      id: pending.id,
      platform: pending.platform,
      deviceName: pending.deviceName ?? null,
      expiresAt: new Date(pending.expiresAt).toISOString(),
      // The program and the browser of a sign-in on one computer reach
      // Archestra from the same address. Another one is a hint that someone
      // else started the request: the page asks the person to make sure.
      startedElsewhere: Boolean(
        pending.startIp && approverIp && pending.startIp !== approverIp,
      ),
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
            revokedInArchestra: false,
          },
        ],
      };
    }
    return {
      ...common,
      clientId: pending.clients[0]?.clientId ?? null,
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
      ).map(({ revokedByAnother: _, ...client }) => {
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
const CODE_REFUSED =
  "This sign-in expired or was already used. Run archestra login again.";
/** A login command whose setup code is gone, in the deployment's own name. */
const setupCodeExpired = () =>
  `This login command expired. Copy a new one from ${archestraMcpBranding.appName}.`;
const CACHE_UNAVAILABLE =
  "Connection status is temporarily unavailable. Retry this request. Do not start a new installer.";
const BIND_REFUSED =
  "The setup must be unused, belong to you, and match the requested client and operating system. Start the installer again.";
/** The request stays open after a refused batch bind, so the person can approve again. */
const BATCH_BIND_REFUSED =
  "Each setup must be unused, belong to you, and match its app and operating system. Check the apps, then approve again.";

interface DecideParams {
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
}

type StartAnswer =
  | {
      id: string;
      /** Half of the request's secret, for the token exchange. */
      exchangeKey: string;
      expiresAt: string;
      verificationPath: string;
    }
  | {
      /** A sign-in approved with a setup code. */
      status: "approved";
      deviceCode: string;
      clients: BoundConnectClient[];
    };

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
  /** Where the browser takes the answer to the program. */
  redirect: LoopbackRedirect;
  exchange: ExchangeRecord;
  /** The address the program started the request from. */
  startIp?: string | null;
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
  /** The approval signs the program in: the server builds the setups. */
  signIn?: boolean;
  /** Where the browser takes the answer to the program. */
  redirect: LoopbackRedirect;
  exchange: ExchangeRecord;
  /** The address the program started the request from. */
  startIp?: string | null;
}

/** What an authorization code is kept with, beside its exchange record. */
interface CodeExtra {
  pollHash: string;
}

type Pending = SinglePending | BatchPending;

interface Viewer {
  userId: string;
  organizationId: string;
  /** The address of the browser that reviews the request. */
  ip?: string | null;
}

/** The program's start request, as an audit row names it. */
export interface Requester {
  ip: string;
  userAgent: string | null;
  requestId: string;
  method: string;
  path: string;
  route: string | null;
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
  /** An approved sign-in: whom its grant is for. */
  signedIn?: SignedIn;
  /** The sign-in's grant was issued: it is not issued again. */
  redeemed?: boolean;
}

/** Whom the grant of an approved sign-in is for, and on which computer. */
interface SignedIn {
  userId: string;
  organizationId: string;
  deviceName: string | null;
  platform: ConnectionSetupPlatform;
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

function codeKey(codeHash: string): AllowedCacheKey {
  return `${CacheKey.ClientConnection}-code-${codeHash}`;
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

async function writeConnectionState<T>(
  key: AllowedCacheKey,
  value: T,
  ttl: number,
): Promise<void> {
  try {
    await cacheManager.set(key, value, ttl);
  } catch (error) {
    throw unavailable(error);
  }
}

function unavailable(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  return new ApiError(503, CACHE_UNAVAILABLE);
}

/** Puts a taken poll state back, until the request's own expiry. */
async function writeBack(
  key: AllowedCacheKey,
  state: BatchPollState,
): Promise<void> {
  await cacheManager
    .set(key, state, Math.max(1, state.expiresAt - Date.now()))
    .catch(() => undefined);
}

async function publishPoll(
  pending: Pending,
  answer: {
    status: "approved" | "denied";
    bound?: BoundConnectClient[];
    signedIn?: SignedIn;
  },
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
    approved: true,
  });
  return built;
}

/**
 * Builds the setup of each app on the server, for the signed-in person: from
 * the app's earlier setup on that computer, else from the page's defaults.
 * Every app asked for is in one of the two lists. A `current` app is set up
 * too: the program names one only once the refresh of its setup was refused,
 * so the setup is revoked, or something it gives is gone (its provider key was
 * deleted). `refused`: the apps with nothing offered, or whose setup the
 * checks refused, and why.
 */
async function buildSetups(params: {
  clients: BatchClientConnectionStart["clients"];
  platform: ConnectionSetupPlatform;
  deviceName: string | null;
  user: { id: string; email: string };
  organizationId: string;
  pageOrigin: string | null;
  /**
   * The person approves this run (a sign-in). With no approval, a setup that
   * someone else revoked is not made again.
   */
  approved: boolean;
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
    // The parts the program asked for this app (`archestra parts`).
    const programExclude =
      params.clients.find((asked) => asked.clientId === client.clientId)
        ?.exclude ?? null;
    if (!params.approved && client.revokedByAnother) {
      refused.push({
        clientId: client.clientId,
        reason: revokedByAdmin(client.clientId),
      });
      continue;
    }
    const body = await defaultConnectionSetupBody({
      clientId: client.clientId,
      platform: params.platform,
      previous: client.previous,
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

const revokedByAdmin = (clientId: ConnectionSetupClientId) =>
  `An admin revoked this app's setup in ${archestraMcpBranding.appName}. Ask your admin first. To set it up again, run archestra disconnect ${clientId} --forget, then connect it.`;

const NOT_KEPT = "The setup could not be kept for this sign-in. Try again.";
