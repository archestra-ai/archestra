import { APPA_SESSION_HEADER } from "@archestra/shared";
import type { FastifyRequest } from "fastify";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import config from "@/config";
import logger from "@/logging";
import { ConversationModel } from "@/models";
import OpenAppaSessionModel from "@/models/openappa-session";
import OpenAppaUnenforcedModel from "@/models/openappa-unenforced";
import type { RuntimeIdentitySnapshot } from "@/models/proxy-request-context";
import { clientSessionId, scopedSessionId } from "@/openappa/actor";
import { resolveChildTrajectoryReferences } from "@/openappa/child-trajectory-reference";
import { newestLast, sessionLineage } from "@/openappa/lineage";
import {
  APPA_PARENT_HEADER,
  type AppaChatSource,
  isAppaDelegatedRun,
  isWellFormedAppaId,
  type OpenAppaSession,
  sessionFromHeaders,
} from "@/openappa/service";
import {
  APPA_SUBAGENT_BINDING_HEADER,
  verifySubagentBinding,
} from "@/openappa/subagent-binding";
import {
  isUnenforcedSession,
  unenforcedSessionReason,
} from "@/openappa/unenforced";
import {
  type AppaSessionIdentity,
  type AppaWireFamily,
  appaWireFamily,
  sessionReceiptEvidence,
} from "@/openappa/wire";
import type { OpenappaIngress } from "@/proxy/plugins/appa-plugin-archestra/host/ingress";
import {
  APPA_CLIENT_ADAPTERS,
  appaReviewedSession,
  appaTrajectory,
  extractAppaSessionIdentity,
  nativeSpawnParentId,
} from "@/proxy/plugins/appa-plugin-archestra/session-identity";
import type { AppaTrustedContext } from "@/proxy/plugins/appa-plugin-archestra/types";
import { withCallerScope } from "@/proxy/plugins/appa-plugin-archestra/utils";
import type { GatewayToolIdentity } from "@/routes/proxy/utils/gateway-tool-names";
import {
  isRuntimeWorkspaceSession,
  RUNTIME_BINDING_HEADER,
  resolveRuntimeIdentityByVirtualKeys,
  resolveRuntimeSessionForWorkspace,
  runtimeBindingAuthorizes,
  runtimeSessionConflicts,
} from "@/services/agent-runtime/runtime-identity";
import { disconnectReferenceInBody } from "@/services/connection-disconnect-reference";
import {
  carriesConnectionSetupReference,
  connectionProxySetupContext,
  readVerifiedConnectionProxySetup,
} from "@/services/connection-proxy-setup-context";
import { claimConnectionSetupConversation } from "@/services/connection-setup-conversation-claim";
import { nativeSetupClientFromProvenance } from "@/services/connection-setup-scope";
import { ApiError } from "@/types";
import type { UnsupportedAppaClientAction } from "@/types/guardrails-policy";

/**
 * Whether this request is the installer's own conversation under an approved
 * connection setup, which OpenAPPA lets through ungoverned. The conversation
 * claim is recorded whether or not OpenAPPA is active.
 */
export async function resolveInstallerSetupBypass(params: {
  request: FastifyRequest;
  body: unknown;
  agent: { id: string; organizationId: string };
  virtualKeyIds: readonly (string | undefined)[];
  appaActive: boolean;
}): Promise<boolean> {
  const { request, body, agent, appaActive } = params;
  const approvedProxySetupContext = connectionProxySetupContext(request.raw);
  let verifiedProxySetup: ReturnType<typeof readVerifiedConnectionProxySetup>;
  if (approvedProxySetupContext) {
    for (const keyId of params.virtualKeyIds) {
      if (!keyId) continue;
      verifiedProxySetup = readVerifiedConnectionProxySetup({
        token: approvedProxySetupContext,
        organizationId: agent.organizationId,
        virtualApiKeyId: keyId,
        proxyAgentId: agent.id,
        secret: config.auth.secret,
      });
      if (verifiedProxySetup) break;
    }
  }
  const approvedProxySetup = verifiedProxySetup !== undefined;
  // The setup URL stays in the client's settings for the whole window, so
  // sessions started after the setup send it too. The reference must be in
  // this request, and the first well-formed native conversation to present
  // it owns the exemption until the token expires.
  const carriesReference =
    approvedProxySetup &&
    !!approvedProxySetupContext &&
    carriesConnectionSetupReference({
      token: approvedProxySetupContext,
      requestBody: body,
      secret: config.auth.secret,
    });
  const installerConversation =
    carriesReference &&
    verifiedProxySetup !== undefined &&
    (await claimConnectionSetupConversation({
      organizationId: verifiedProxySetup.organizationId,
      setupId: verifiedProxySetup.setupId,
      expiresAt: verifiedProxySetup.expiresAt,
      headers: request.headers,
      requestBody: body,
    }));
  const installerSetupBypass = appaActive && installerConversation;
  if (installerSetupBypass) {
    logger.info(
      { profileId: agent.id, proof: "approved-installer" },
      "OpenAPPA bypass active for connection setup",
    );
  } else if (appaActive && approvedProxySetup) {
    logger.info(
      { profileId: agent.id },
      "OpenAPPA connection setup URL outside the installer's conversation; Guardrails apply",
    );
  }
  return installerSetupBypass;
}

/**
 * Whether this request belongs to the conversation that is disconnecting a
 * client, which OpenAPPA lets through ungoverned as it does the installer's.
 * The cleanup removes the gateway, and with it the remedy tools a blocked
 * step would need. The Connect page hands the signed-in person a reference
 * with the cleanup prompt; the first well-formed native conversation of that
 * person to present it owns the exemption until the reference expires.
 */
export async function resolveDisconnectBypass(params: {
  request: FastifyRequest;
  body: unknown;
  agent: { id: string; organizationId: string };
  /** The person a credential of this request proved, if any. */
  authenticatedUserId: string | undefined;
  appaActive: boolean;
}): Promise<boolean> {
  const { agent, authenticatedUserId } = params;
  if (!params.appaActive || !authenticatedUserId) return false;
  const reference = disconnectReferenceInBody({
    body: params.body,
    organizationId: agent.organizationId,
    userId: authenticatedUserId,
    secret: config.auth.secret,
  });
  if (!reference) return false;
  const disconnecting = await claimConnectionSetupConversation({
    organizationId: agent.organizationId,
    setupId: `disconnect:${authenticatedUserId}:${reference.reference}`,
    expiresAt: reference.expiresAt,
    headers: params.request.headers,
    requestBody: params.body,
  });
  logger.info(
    { profileId: agent.id },
    disconnecting
      ? "OpenAPPA bypass active for a client disconnect"
      : "OpenAPPA disconnect reference outside its conversation; Guardrails apply",
  );
  return disconnecting;
}

/**
 * Decides whether OpenAPPA governs this request, only observes it, or leaves
 * it alone, and binds the session it governs. Throws the refusals of an
 * enforced deployment. Fills the APPA session headers in `request.headers`
 * that the plugin and the provider-bound request read.
 */
export async function admitOpenappaRequest(params: {
  request: FastifyRequest;
  body: unknown;
  /** The request body the plugin reads, as the request adapter holds it. */
  originalRequest: unknown;
  interactionType: string;
  agent: { id: string; organizationId: string };
  principal: OpenappaPrincipal;
  deployment: OpenappaDeployment;
  /** Set for the proxy's loopback Chat call path. */
  chatSource: AppaChatSource | undefined;
  /** The request is a platform compaction summary (chat or A2A). */
  summaryRequest?: boolean;
  externalAgentId: string | undefined;
  /** A call this process proved it made itself (in-process or guardrail proof). */
  inProcessRequest: boolean;
  /** A guardrail call: the platform's own annotator or review model. */
  internalCall: boolean;
  /** The installer's own conversation, or the one disconnecting a client. */
  connectionProcedureBypass: boolean;
  ingress: OpenappaIngress;
  toolIdentity: GatewayToolIdentity;
  runtimeSnapshot?: RuntimeIdentitySnapshot;
}): Promise<OpenappaAdmission> {
  const { request, body, agent, principal, chatSource, ingress } = params;
  const headers = request.headers as Record<
    string,
    string | string[] | undefined
  >;
  const { active: appaActive, observing: appaObserving } = params.deployment;
  const {
    authenticatedUserId,
    authenticatedApp,
    virtualKeyId,
    passthroughVirtualKeyId,
    serviceAccountId,
  } = principal;
  const { connectionProcedureBypass } = params;
  const isInternalChat = chatSource !== undefined;
  // Captures raw client headers before conversion to X-Appa-* headers.
  // Child trajectory validation checks against these original claims.
  const claims = {
    sessionId: firstHeaderValue(headers[APPA_SESSION_HEADER.toLowerCase()]),
    parentId: firstHeaderValue(headers[APPA_PARENT_HEADER.toLowerCase()]),
  };
  // APPA recognizes Chat only after the loopback caller's owner,
  // organization, profile, and conversation root have been bound below.
  // Internal agents (Chat, Slack, A2A, etc.) share the loopback boundary.
  // External clients still need platform authentication; a session ID or
  // user attribution header alone is not a credential.
  const isInternalRequest = params.inProcessRequest;
  const unauthenticated =
    !isInternalRequest &&
    !authenticatedUserId &&
    !authenticatedApp &&
    !virtualKeyId;
  // A passthrough key with no person behind it is the key of a service
  // account's Agent Runtime run on a person's subscription. It is admitted
  // below, and only as the run it is bound to.
  if (appaActive && unauthenticated && !passthroughVirtualKeyId) {
    throw new ApiError(401, "OpenAPPA requires an authenticated proxy request");
  }
  // The person behind the request, when the platform authenticated one.
  // A platform request over loopback names its user in a header the
  // platform itself wrote; a request that brings a credential of its own
  // is a client's, and its user is what that credential proves, not what
  // a header says: over the frontend's loopback rewrite the header is
  // anyone's to write. Chat keeps the header: its conversation is
  // ownership-checked against it below.
  const appaUserId =
    authenticatedUserId ??
    (isInternalRequest &&
    (isInternalChat || (!authenticatedApp && !virtualKeyId))
      ? principal.userId
      : undefined);
  // A delegated run an OpenAPPA spawn bound to a child trajectory carries
  // the executor's signed binding; its turns run on that trajectory.
  const subagentToken = isInternalRequest
    ? firstHeaderValue(headers[APPA_SUBAGENT_BINDING_HEADER.toLowerCase()])
    : undefined;
  const subagentBinding = subagentToken
    ? verifySubagentBinding(subagentToken, {
        organizationId: agent.organizationId,
        agentId: agent.id,
      })
    : null;
  // A child that claims a trajectory it cannot prove must not run unbound.
  if (appaActive && subagentToken && !subagentBinding) {
    throw new ApiError(403, "OpenAPPA subagent binding is invalid or expired");
  }
  // Other delegated A2A runs share the parent's logging session, but have
  // no APPA child-return lifecycle. Keep their events out of that
  // trajectory; the existing guardrails still evaluate the child
  // independently. Only the trusted internal executor's agent chain
  // selects this path.
  const delegatedRun =
    !subagentBinding &&
    isInternalRequest &&
    isAppaDelegatedRun(agent.id, params.externalAgentId);
  const runtimeLookup =
    (appaActive || appaObserving) && (virtualKeyId || passthroughVirtualKeyId)
      ? await resolveRuntimeIdentityByVirtualKeys({
          virtualKeyIds: [virtualKeyId, passthroughVirtualKeyId],
          organizationId: agent.organizationId,
          snapshot: params.runtimeSnapshot,
        })
      : { status: "unbound" as const };
  if (
    appaActive &&
    !connectionProcedureBypass &&
    runtimeLookup.status === "conflict"
  ) {
    throw new ApiError(
      400,
      "OpenAPPA runtime credentials do not name one workspace",
    );
  }
  const runtimeIdentity =
    runtimeLookup.status === "bound" ? runtimeLookup.identity : null;
  if (appaActive && unauthenticated && !runtimeIdentity) {
    throw new ApiError(401, "OpenAPPA requires an authenticated proxy request");
  }
  if (
    runtimeIdentity?.actorKind === "user" &&
    appaUserId &&
    appaUserId !== runtimeIdentity.actorId
  ) {
    throw new ApiError(
      401,
      "OpenAPPA runtime credential does not match the authenticated user",
    );
  }
  const presentedRuntimeSession = claims.sessionId;
  if (
    appaActive &&
    !connectionProcedureBypass &&
    runtimeIdentity &&
    runtimeSessionConflicts({
      workloadName: runtimeIdentity.workloadName,
      presentedSession: presentedRuntimeSession,
    })
  ) {
    throw new ApiError(
      400,
      "OpenAPPA session does not match the authenticated runtime workspace",
    );
  }
  const runtimeBindingToken = firstHeaderValue(
    headers[RUNTIME_BINDING_HEADER.toLowerCase()],
  );
  const runtimeBindingMatches =
    runtimeIdentity !== null &&
    runtimeBindingAuthorizes({
      token: runtimeBindingToken,
      secret: config.openappa.offerSigningSecret,
      identity: runtimeIdentity,
    });
  if (
    appaActive &&
    !connectionProcedureBypass &&
    runtimeIdentity &&
    !runtimeBindingMatches
  ) {
    // An image whose client predates the binding sends none. Only that
    // case is named: why a presented binding failed stays undisclosed.
    const bindingMissing = !runtimeBindingToken;
    logger.warn(
      {
        agentId: runtimeIdentity.agentId,
        workspaceId: runtimeIdentity.workspaceId,
        taskId: runtimeIdentity.taskId,
        reason: bindingMissing ? "missing" : "invalid",
      },
      "OpenAPPA rejected a runtime request without a verified binding",
    );
    throw new ApiError(
      400,
      bindingMissing
        ? "This run's image did not send the X-Archestra-Runtime-Binding header that Guardrails require. Rebuild the image on a current maintained agent image, or send ARCHESTRA_AGENT_RUNTIME_BINDING in that header. Then start a new run."
        : "OpenAPPA runtime binding does not match this run",
    );
  }
  const runtimeWorkspace =
    runtimeIdentity && runtimeBindingMatches
      ? await resolveRuntimeSessionForWorkspace({
          organizationId: runtimeIdentity.organizationId,
          workspaceId: runtimeIdentity.workspaceId,
        })
      : undefined;
  const runtimeSession: OpenAppaSession | undefined = runtimeWorkspace
    ? { ...runtimeWorkspace.session, presenter: "runtime" }
    : undefined;
  // A bound subagent ends its turns the way a runtime workspace does: its
  // return is keyed by the spawn call that opened it.
  const runtimeSessionId =
    runtimeSession?.session_id ?? subagentBinding?.session.session_id;
  const runtimeTaskId = runtimeSession
    ? runtimeIdentity?.taskId
    : subagentBinding?.spawnCallId;
  const facts: AdmissionFacts = {
    claims,
    ...(runtimeSessionId ? { runtimeSessionId, runtimeTaskId } : {}),
    ...(runtimeSession ? { agentRuntimeRun: true as const } : {}),
    ...(chatSource ? { chatSource } : {}),
    ...(params.summaryRequest ? { summaryRequest: true as const } : {}),
  };
  // Enforcement rejects conflicts above; observing and setup-bypass paths
  // must also avoid adopting the conflicting workspace's authority.
  const boundRuntimeIdentity =
    runtimeIdentity &&
    runtimeBindingMatches &&
    !runtimeSessionConflicts({
      workloadName: runtimeIdentity.workloadName,
      presentedSession: presentedRuntimeSession,
    })
      ? runtimeIdentity
      : null;
  if (
    (appaActive || appaObserving) &&
    boundRuntimeIdentity &&
    presentedRuntimeSession === undefined
  ) {
    headers[APPA_SESSION_HEADER.toLowerCase()] =
      boundRuntimeIdentity.workloadName;
  }
  const callerId = appaUserId
    ? `user:${appaUserId}`
    : boundRuntimeIdentity
      ? boundRuntimeIdentity.principal
      : authenticatedApp
        ? `app:${authenticatedApp.id}`
        : virtualKeyId
          ? `virtual-key:${virtualKeyId}`
          : // An in-process run as a service account (A2A, schedules) acts
            // under the account's synthetic user id, which is the caller the
            // gateway checks this session's runtime proofs against.
            isInternalRequest && serviceAccountId
            ? `user:${serviceAccountUserId(serviceAccountId)}`
            : undefined;
  // A platform request over loopback that brings no credential of its own.
  // Only such a request may name an unscoped session in the header.
  const platformLoopback =
    isInternalRequest &&
    !authenticatedUserId &&
    !authenticatedApp &&
    !virtualKeyId;
  const unsupportedClient =
    appaActive &&
    !connectionProcedureBypass &&
    !isInternalChat &&
    !delegatedRun &&
    headers[APPA_SESSION_HEADER.toLowerCase()] === undefined &&
    headers[APPA_PARENT_HEADER.toLowerCase()] === undefined &&
    !APPA_CLIENT_ADAPTERS.some((adapter) =>
      adapter.matches({ headers, requestBody: body }),
    );
  // The platform's own guardrail models bypass OpenAPPA entirely. The proof
  // is a per-process secret, so it alone identifies them, whatever credential
  // they carry: the organization's default key may be a virtual key.
  if (
    unsupportedClient &&
    params.deployment.unsupportedClientAction === "block" &&
    !params.internalCall
  ) {
    throw new ApiError(
      400,
      "OpenAPPA does not recognize this client, so Guardrails blocked the request. Add an X-Appa-Session-ID header to each request, or ask an administrator to allow unrecognized clients.",
    );
  }
  if (appaActive && ingress.childTrajectoryReferences?.length) {
    ingress.childTrajectoryReceipts = [
      ...(ingress.childTrajectoryReceipts ?? []),
      ...(await resolveChildTrajectoryReferences({
        organizationId: agent.organizationId,
        callerId,
        references: ingress.childTrajectoryReferences,
      })),
    ];
  }
  // The facts that bind a child trajectory. Read without preparing the
  // request for enforcement, which changes the body and refuses tool
  // shapes that OpenAPPA cannot govern. Built only for an OpenAPPA session.
  const lineageRequest = (
    identity: AppaSessionIdentity,
  ): AppaTrustedContext["request"] => ({
    tools: undefined,
    session: identity,
    customTools: new Set(),
    declaredTools: [],
    ...(ingress.delegationMarkers
      ? { delegation: { markers: ingress.delegationMarkers } }
      : {}),
    ...(ingress.childReturns ? { childReturns: ingress.childReturns } : {}),
    ...(ingress.releasedSpawnCalls
      ? { releasedSpawnCalls: ingress.releasedSpawnCalls }
      : {}),
    ...(ingress.childTrajectoryReceipts
      ? { childTrajectoryReceipts: ingress.childTrajectoryReceipts }
      : {}),
  });
  if (
    appaActive &&
    !connectionProcedureBypass &&
    !delegatedRun &&
    !params.internalCall &&
    !unsupportedClient
  ) {
    // Extract client-native session metadata into APPA session identity.
    // Client adapters resolve resume, fork, and compaction semantics
    // before falling back to generic wire properties.
    const incomingAppaSessionHeader =
      headers[APPA_SESSION_HEADER.toLowerCase()];
    const family = appaWireFamily(params.interactionType);
    const identity = clientSessionIdentity({
      family,
      body,
      headers,
      clientWire: ingress.clientWire,
      agentRuntimeRun: boundRuntimeIdentity !== null,
    });
    const hasNativeClientSession =
      nativeSetupClientFromProvenance(identity.provenance) !== undefined;
    if (
      hasNativeClientSession &&
      identity.sessionId !== undefined &&
      !isWellFormedAppaId(identity.sessionId)
    ) {
      throw new ApiError(
        400,
        "OpenAPPA requires a valid client-native session ID",
      );
    }
    // Receipts were stripped from history above, before any forwarding or
    // logging. APPA now resolves the collected codes into lineage evidence
    // owned by this caller.
    const receiptSessions = callerId
      ? await sessionReceiptEvidence({
          organizationId: agent.organizationId,
          callerId,
          codes: ingress.strippedReceiptCodes,
        })
      : [];
    // History carrying stamps or verified session receipts identifies
    // parent context. A new session opens as a fork of its deepest ancestor.
    const traceable =
      callerId &&
      identity.sessionId &&
      (family ?? ingress.clientWire) &&
      !isInternalChat &&
      !incomingAppaSessionHeader &&
      !headers[APPA_PARENT_HEADER.toLowerCase()] &&
      !nativeSpawnParentId({
        headers,
        body,
        sessionId: identity.sessionId,
      });
    fillAppaSessionHeaders(headers, identity);
    let session = sessionFromHeaders({
      headers,
      organizationId: agent.organizationId,
      callerId,
      // Chat sessions use conversation IDs with verified ownership.
      ...(isInternalChat
        ? {}
        : {
            // Scope external sessions to the authenticated principal.
            scope:
              platformLoopback && incomingAppaSessionHeader !== undefined
                ? undefined
                : callerId,
            // Bind fallback root if no session was provided.
            fallbackSessionId: callerId ? `${callerId}@${agent.id}` : undefined,
          }),
    });
    // The executor signed the trajectory its spawn bound; the child's own
    // headers name the parent conversation and carry no authority here.
    if (subagentBinding) session = subagentBinding.session;
    if (runtimeSession) {
      if (session?.session_id !== runtimeSession.session_id) {
        throw new ApiError(
          400,
          "OpenAPPA runtime request does not match its bound workspace",
        );
      }
      // The launcher stored the authenticated parent before giving the pod data.
      session = runtimeSession;
    } else if (session && !subagentBinding) {
      // No binding vouches for this request: it may neither continue a family
      // an Agent Runtime run opened nor open the one a run's workspace owns.
      if (
        await isRuntimeWorkspaceSession({
          organizationId: agent.organizationId,
          sessionId: session.session_id,
        })
      ) {
        throw new ApiError(
          409,
          "This OpenAPPA session belongs to an Agent Runtime run; only a request carrying that run's binding opens it",
        );
      }
      session = { ...session, presenter: "attended" };
    }
    if (!session)
      throw new ApiError(
        400,
        "OpenAPPA requires valid X-Appa-Session-ID and optional X-Appa-Parent-ID headers",
      );
    if (callerId && session.session_id === `${callerId}@${agent.id}`) {
      // Every conversation of this credential on this agent now shares one
      // root: a turn ending in one releases the offers of the others.
      logger.warn(
        { agentId: agent.id, callerId },
        "OpenAPPA bound a fallback root because the client reported no session",
      );
    }
    const trajectory = appaTrajectory({
      adapters: APPA_CLIENT_ADAPTERS,
      headers,
      requestBody: params.originalRequest,
      trustedContext: {
        session,
        profileId: agent.id,
        toolIdentity: params.toolIdentity,
        request: lineageRequest(identity),
        ...facts,
      },
    });
    // A verified child can replay its parent's receipts and its own native
    // history before the bare native ID has ever governed a root session.
    // Resolve the signed child binding first: ordinary fork tracing applies
    // only to requests that did not bind to a child trajectory.
    const traced =
      traceable && callerId && !trajectory.child
        ? await tracedSessions({
            organizationId: agent.organizationId,
            callerId,
            stamped: ingress.trajectoryStamps.map((stamp) => stamp.sessionId),
            receiptSessions,
          })
        : [];
    const lineage =
      traced.length > 0 && callerId && identity.sessionId
        ? await sessionLineage({
            organizationId: agent.organizationId,
            sessionId: identity.sessionId,
            traced,
            scope: (session) => scopedSessionId(callerId, session),
          })
        : undefined;
    if (lineage?.forkOf || lineage?.imports.length) {
      session = {
        ...session,
        ...(lineage.forkOf && { fork_of: lineage.forkOf }),
        ...(lineage.imports.length > 0 && { imports: lineage.imports }),
      };
      trajectory.session = session;
    }
    if (
      !runtimeSession &&
      !subagentBinding &&
      trajectory.adapter?.isEphemeralSideRequest?.({
        headers,
        requestBody: params.originalRequest,
      })
    ) {
      return { kind: "ungoverned" };
    }
    if (await unenforcedSessionReason(trajectory.session)) {
      // The session started while enforcement was off. OpenAPPA never
      // governs it: the request goes on as if enforcement were off.
      logger.info(
        { sessionId: session.session_id },
        "OpenAPPA ignores a session that started while Guardrails enforcement was off",
      );
      return trajectory.session.parent_id && !ingress.clientCompaction
        ? { kind: "ungoverned", withdrawnChildReturn: true }
        : { kind: "ungoverned" };
    }
    // A side review, such as a Codex auto-review, copies the history of the
    // session it reviews into a thread of its own. When that session is out
    // of OpenAPPA, its review is too: governed, it would be refused for what
    // it copied, and the session could not continue. The review follows only
    // the one session the runtime recorded for the agent that asked for it.
    // A session the platform bound, a runtime workspace or a delegated run, is
    // not the caller's to name, and its review is bound to that same session.
    const reviewed =
      runtimeSession || subagentBinding
        ? undefined
        : await recordedReviewedSession(trajectory);
    if (reviewed && (await isUnenforcedSession(reviewed))) {
      logger.info(
        {
          sessionId: session.session_id,
          reviewedSessionId: reviewed.session_id,
        },
        "OpenAPPA ignores a side review of a session that started while Guardrails enforcement was off",
      );
      return { kind: "ungoverned" };
    }
    // A Chat session is a conversation, and the request must name the
    // user whose conversation it is: without one there is nothing to
    // check the binding against, so the request is refused rather than
    // bound unchecked.
    let verifiedConversationId: string | undefined;
    if (isInternalChat && !appaUserId)
      throw new ApiError(
        403,
        "OpenAPPA Chat session requires the conversation's user",
      );
    if (isInternalChat && appaUserId) {
      const conversationAgentId = await ConversationModel.getAgentIdForUser(
        session.session_id,
        appaUserId,
        agent.organizationId,
      );
      if (
        !conversationAgentId ||
        (chatSource !== "chat:compaction" && conversationAgentId !== agent.id)
      ) {
        throw new ApiError(
          403,
          "OpenAPPA Chat session does not match the authenticated conversation",
        );
      }
      verifiedConversationId = session.session_id;
    } else if (subagentBinding && appaUserId) {
      const rootCandidate = clientSessionId(
        subagentBinding.session.session_id,
      ).split(":")[0];
      if (
        rootCandidate &&
        UUID_CONVERSATION_ID_PATTERN.test(rootCandidate) &&
        (await ConversationModel.getAgentIdForUser(
          rootCandidate,
          appaUserId,
          agent.organizationId,
        ))
      ) {
        verifiedConversationId = rootCandidate;
      }
    }
    return {
      kind: "governed",
      session,
      identity,
      callerId,
      family,
      hasNativeClientSession,
      facts: verifiedConversationId
        ? { ...facts, conversationId: verifiedConversationId }
        : facts,
    };
  }
  if (
    appaObserving &&
    !delegatedRun &&
    !subagentToken &&
    !params.internalCall &&
    (isInternalRequest ||
      authenticatedUserId ||
      authenticatedApp ||
      virtualKeyId)
  ) {
    // The session a request has while enforcement is off, for the records
    // OpenAPPA reads once it turns on. Nothing governs it.
    const observedSession = observedAppaSession({
      headers,
      body,
      interactionType: params.interactionType,
      clientWire: ingress.clientWire,
      organizationId: agent.organizationId,
      callerId,
      isInternalChat,
      platformLoopback,
      agentRuntimeRun: boundRuntimeIdentity !== null,
    });
    // A run's workspace session is recorded only for the run itself: an
    // unbound request recorded under it would mark the run started while off.
    if (
      observedSession &&
      (boundRuntimeIdentity !== null ||
        !(await isRuntimeWorkspaceSession({
          organizationId: agent.organizationId,
          sessionId: observedSession.session_id,
        }).catch((error) => {
          // Off, nothing governs the turn: an unknown owner only goes unrecorded.
          logger.warn(
            { err: error, sessionId: observedSession.session_id },
            "OpenAPPA could not check the observed session against Agent Runtime workspaces",
          );
          return true;
        })))
    )
      return {
        kind: "observed",
        trustedContext: {
          session: observedSession,
          profileId: agent.id,
          toolIdentity: params.toolIdentity,
          request: lineageRequest({}),
          ...facts,
          compaction: ingress.clientCompaction && !isInternalChat,
          enforcement: "inactive",
        },
      };
  }
  return { kind: "ungoverned" };
}

// ===

export type OpenappaAdmission =
  | {
      kind: "ungoverned";
      /** A child out of OpenAPPA, whose earlier return instructions no longer apply. */
      withdrawnChildReturn?: true;
    }
  /** Enforcement is off; OpenAPPA records the session for when it turns on. */
  | { kind: "observed"; trustedContext: AppaTrustedContext }
  | {
      kind: "governed";
      session: OpenAppaSession;
      identity: AppaSessionIdentity;
      callerId: string | undefined;
      family: AppaWireFamily | undefined;
      hasNativeClientSession: boolean;
      facts: AdmissionFacts;
    };

/** What every trusted context of the request says about its lineage. */
type AdmissionFacts = Pick<
  AppaTrustedContext,
  | "claims"
  | "runtimeSessionId"
  | "runtimeTaskId"
  | "agentRuntimeRun"
  | "chatSource"
  | "conversationId"
  | "summaryRequest"
>;

const UUID_CONVERSATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type OpenappaPrincipal = {
  /** The user a platform credential proves, not one a header names. */
  authenticatedUserId: string | undefined;
  authenticatedApp: { id: string } | undefined;
  virtualKeyId: string | undefined;
  passthroughVirtualKeyId: string | undefined;
  /** The user the request is attributed to, which a header may name. */
  userId: string | undefined;
  /** The service account a platform credential or in-process proof names. */
  serviceAccountId: string | undefined;
};

type OpenappaDeployment = {
  active: boolean;
  /** The feature is on while enforcement is off. */
  observing: boolean;
  unsupportedClientAction: UnsupportedAppaClientAction;
};

/**
 * Fills the APPA session and parent headers from the client's own session
 * identity when the request did not send them. The enforced path and the
 * observer both use it, so they read the same session from a request.
 */
function fillAppaSessionHeaders(
  headers: Record<string, string | string[] | undefined>,
  identity: AppaSessionIdentity,
): void {
  const sessionHeader = APPA_SESSION_HEADER.toLowerCase();
  const parentHeader = APPA_PARENT_HEADER.toLowerCase();
  if (
    identity.sessionId &&
    isWellFormedAppaId(identity.sessionId) &&
    !headers[sessionHeader]
  )
    headers[sessionHeader] = identity.sessionId;
  if (
    identity.parentId &&
    isWellFormedAppaId(identity.parentId) &&
    !headers[parentHeader]
  )
    headers[parentHeader] = identity.parentId;
}

/**
 * The session a request has while enforcement is off: the one the enforced
 * path binds, without a fork source. Undefined for a client that OpenAPPA
 * cannot govern, or a request that names no valid session of its own. A
 * fallback root is shared by all conversations of a credential, so it is
 * never one session. Never throws, because enforcement is off.
 */
function observedAppaSession(params: {
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
  interactionType: Parameters<typeof appaWireFamily>[0];
  clientWire: OpenappaIngress["clientWire"];
  organizationId: string;
  callerId: string | undefined;
  isInternalChat: boolean;
  /** A platform request over loopback with no credential of its own. */
  platformLoopback: boolean;
  agentRuntimeRun: boolean;
}): OpenAppaSession | undefined {
  const sessionHeader = APPA_SESSION_HEADER.toLowerCase();
  const parentHeader = APPA_PARENT_HEADER.toLowerCase();
  const incoming = params.headers[sessionHeader];
  const governable =
    params.isInternalChat ||
    incoming !== undefined ||
    params.headers[parentHeader] !== undefined ||
    APPA_CLIENT_ADAPTERS.some((adapter) =>
      adapter.matches({ headers: params.headers, requestBody: params.body }),
    );
  if (!governable) return undefined;
  try {
    const identity = clientSessionIdentity({
      family: appaWireFamily(params.interactionType),
      body: params.body,
      headers: params.headers,
      clientWire: params.clientWire,
      agentRuntimeRun: params.agentRuntimeRun,
    });
    const headers = { ...params.headers };
    fillAppaSessionHeaders(headers, identity);
    return sessionFromHeaders({
      headers,
      organizationId: params.organizationId,
      callerId: params.callerId,
      ...(params.isInternalChat
        ? {}
        : {
            scope:
              params.platformLoopback && incoming !== undefined
                ? undefined
                : params.callerId,
          }),
    });
  } catch (error) {
    // Enforcement is off, so the request goes on either way. A request
    // without a usable session id is expected; anything else is not.
    const details = { err: error };
    if (error instanceof ApiError)
      logger.debug(
        details,
        "OpenAPPA does not record a request without a usable session id while Guardrails enforcement is off",
      );
    else
      logger.warn(
        details,
        "OpenAPPA could not read the session of a request while Guardrails enforcement is off",
      );
    return undefined;
  }
}

/**
 * The session the client reports. On a wire OpenAPPA does not read, it is
 * read from the client's own wire when a Unified Model API route translated it,
 * and otherwise from the headers alone.
 */
function clientSessionIdentity(params: {
  family: AppaWireFamily | undefined;
  body: unknown;
  headers: Record<string, string | string[] | undefined>;
  clientWire: OpenappaIngress["clientWire"];
  agentRuntimeRun: boolean;
}): AppaSessionIdentity {
  const { family, body, headers, clientWire, agentRuntimeRun } = params;
  if (family)
    return extractAppaSessionIdentity({
      family,
      body,
      headers,
      agentRuntimeRun,
    });
  if (clientWire)
    return extractAppaSessionIdentity({
      family: clientWire.family,
      body: clientWire.body,
      headers,
      agentRuntimeRun,
    });
  return extractAppaSessionIdentity({
    family: undefined,
    body,
    headers,
    agentRuntimeRun,
  });
}

function firstHeaderValue(
  value: string | string[] | undefined,
): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The session a side review assesses, as the runtime recorded it: the root
 * of the review's tree, or the one child under that root whose own id is the
 * requester's. Any other review, and one whose requester fits no recorded
 * session or several, assesses none.
 */
async function recordedReviewedSession(
  trajectory: ReturnType<typeof appaTrajectory>,
): Promise<OpenAppaSession | undefined> {
  const { session } = trajectory;
  const reviewed = appaReviewedSession(trajectory);
  if (!reviewed) return undefined;
  const scope = {
    organization_id: session.organization_id,
    ...(session.caller_id ? { caller_id: session.caller_id } : {}),
    ...(session.presenter ? { presenter: session.presenter } : {}),
  };
  const requester = withCallerScope(session, reviewed.requesterId);
  if (requester === reviewed.rootSessionId)
    return { ...scope, session_id: reviewed.rootSessionId };
  const query = {
    organizationId: session.organization_id,
    rootSessionId: reviewed.rootSessionId,
    nativeId: reviewed.requesterId,
  };
  const [governed, unenforced] = await Promise.all([
    OpenAppaSessionModel.familyMembersByNativeId(query),
    OpenAppaUnenforcedModel.findFamilyMembers(query),
  ]);
  const members = new Map(
    [...governed, ...unenforced].map((row) => [
      `${row.sessionId}\u0000${row.parentId ?? ""}`,
      row,
    ]),
  );
  if (members.size !== 1) return undefined;
  const [member] = members.values();
  if (!member) return undefined;
  return {
    ...scope,
    session_id: member.sessionId,
    ...(member.parentId ? { parent_id: member.parentId } : {}),
  };
}

/**
 * The sessions a history traces back to. A stamp is only a lookup hint read
 * under this caller's scope, so one naming no session this caller started is
 * ignored. Receipts name sessions the caller already owns. Receipts come last,
 * each session at its newest occurrence.
 */
async function tracedSessions(params: {
  organizationId: string;
  callerId: string;
  stamped: readonly string[];
  receiptSessions: readonly string[];
}): Promise<string[]> {
  const stamped = newestLast(params.stamped);
  const started = await OpenAppaSessionModel.startedSessionIds({
    organizationId: params.organizationId,
    sessionIds: stamped.map((session) =>
      scopedSessionId(params.callerId, session),
    ),
  });
  const known = stamped.filter((session) =>
    started.has(scopedSessionId(params.callerId, session)),
  );
  if (known.length < stamped.length)
    logger.info(
      { ignored: stamped.length - known.length },
      "OpenAPPA ignored trajectory stamps that name no session this caller started",
    );
  return newestLast([...known, ...params.receiptSessions]);
}
