// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

import { isDeepStrictEqual } from "node:util";
import { GOOGLE_DRIVE_MCP_URL, parseFullToolName } from "@archestra/shared";
import { z } from "zod";
import { isServiceAccountUserId } from "@/auth/service-account-user-id";
import { enterpriseTier } from "@/enterprise-tier";
import ConversationModel from "@/models/conversation";
import GuardrailsDeploymentModel from "@/models/guardrails-deployment";
import McpServerModel from "@/models/mcp-server";
import MemberModel from "@/models/member";
import OpenAppaBatteryInstallModel from "@/models/openappa-battery-install";
import OpenAppaSessionModel from "@/models/openappa-session";
import { secretManager } from "@/secrets-manager";
import { ApiError, type InternalMcpCatalog } from "@/types";
import type { BatteryInstall } from "@/types/openappa-batteries";
import { scopedSessionId } from "./actor";
import { DRIVE_CHECKS, WORKSPACE_BATTERY } from "./battery-target";
import { DRIVE_SCOPES, requireDriveCatalog } from "./drive-catalog";
import {
  createPrivately,
  type DriveAnswer,
  findByName,
  noteVersionRead,
  readAsViewer,
  receiptOfWrite,
  requireVersionSeen,
} from "./google-drive-calls";
import { parseLabelRules } from "./google-drive-labels";
import { LOOKUP_HINT } from "./google-drive-lookup";
import {
  driveReach,
  fileReaders,
  isDriveRead,
  judgedMark,
  readAnnotation,
  recheckReach,
  rememberReach,
  writeAnnotation,
} from "./google-drive-reach";
import {
  verifyDriveAccount,
  workspaceAudience,
} from "./google-workspace-directory";
import type { HelperConsultOutcome } from "./helper-bridge";
import { withoutTrajectoryStamp } from "./trajectory-stamp";

export async function driveOAuthInstall(
  organizationId: string,
  catalogId: string,
) {
  const install = await workspaceInstall(organizationId);
  if (!install) return null;
  if (install.catalogId !== catalogId) throw reconnect();
  await requireDriveCatalog(organizationId, catalogId);
  return install;
}

/** Called by the OAuth callback, before saving a grant or replacing a working one. */
export async function bindDriveAccount(params: {
  organizationId: string;
  catalogId: string;
  serverId?: string;
  userId: string;
  tokens: { access_token: string; refresh_token?: string; scope?: string };
}) {
  const { organizationId, catalogId, userId, tokens } = params;
  const install = await driveOAuthInstall(organizationId, catalogId);
  if (!install) return undefined;
  if (isServiceAccountUserId(userId)) throw reconnect();
  const member = await MemberModel.findByIdOrEmail(userId, organizationId);
  if (!member || member.id !== userId) throw reconnect();
  const personal = await personalServers(catalogId, userId);
  if (
    params.serverId
      ? personal.length !== 1 || personal[0]?.id !== params.serverId
      : personal.length
  ) {
    throw new ApiError(
      409,
      "You already have a personal Google Drive connection. Uninstall it in MCP Registry, then connect again.",
    );
  }
  const scopes = tokens.scope?.split(/\s+/);
  if (
    !tokens.refresh_token ||
    !DRIVE_SCOPES.every((scope) => scopes?.includes(scope))
  ) {
    throw new ApiError(
      400,
      "Grant offline access and both requested Google Drive scopes when you connect.",
    );
  }
  const account = await verifyDriveAccount({
    install,
    email: member.email,
    accessToken: tokens.access_token,
  }).catch(() => {
    // A Google client error can include the request headers or a signed assertion.
    throw new ApiError(
      502,
      "Google could not verify this Drive connection. Check the Directory connection and try again.",
    );
  });
  if (!account) throw reconnect();
  return { installId: install.id, userId, email: member.email, ...account };
}

/** The trusted loopback bridge supplies the principal separately from the tool arguments. */
export async function consultWorkspace(params: {
  organizationId: string;
  installId: string;
  externalName: string;
  request: string;
  principal?: string;
  refreshGrant?: RefreshDriveGrant;
}): Promise<HelperConsultOutcome> {
  try {
    const install = await workspaceInstall(params.organizationId);
    if (!install || install.id !== params.installId)
      return { kind: "not_found" };
    const consult: unknown = JSON.parse(params.request);
    if (params.externalName === WORKSPACE_BATTERY) {
      const readers = async (fileId: string) => {
        const caller = await driveCaller(install, params);
        if (!caller) throw unverified();
        return fileReaders({ install, ...caller }, fileId);
      };
      const answer = await workspaceAudience(install, consult, readers);
      return { kind: "answered", answer: { version: 1, answer } };
    }
    const check = DriveCheck.safeParse(params.externalName);
    if (!check.success) return { kind: "not_found" };
    const {
      name,
      declaration: { hint },
      artifact: { args },
    } = Annotation.parse(consult);
    if (name !== check.data) return { kind: "not_found" };
    const { prefix, rules } = await requireDriveCatalog(
      install.organizationId,
      install.catalogId,
    );
    const tool = args.name.slice(args.name.lastIndexOf("/") + 1);
    const rule =
      args.name === `mcp/${prefix}/${tool}` ? rules.get(tool) : undefined;
    const caller =
      rule?.annotator === name && rule.args.safeParse(args.arguments).success
        ? await driveCaller(install, params)
        : null;
    if (!caller?.accessToken) {
      const answer = isDriveRead(tool)
        ? readAnnotation(tool, { mark: "blocked" })
        : {
            delta: {},
            requires: { history: [], attention: ["blocked"] },
            emits: [],
          };
      return { kind: "answered", answer: { version: 1, answer } };
    }
    const { email, accessToken } = caller;
    const labels = parseLabelRules(hint);
    const request = { install, email, tool, args: args.arguments, labels };
    const reach = await driveReach({ ...request, accessToken });
    await rememberReach(request, reach);
    const answer = isDriveRead(tool)
      ? readAnnotation(tool, reach)
      : writeAnnotation(reach);
    return { kind: "answered", answer: { version: 1, answer } };
  } catch {
    return {
      kind: "failed",
      cause: "audience_refused",
      reason: "Google Workspace could not verify the account or audience",
    };
  }
}

/**
 * Tell Claude which Drive calls keep a shared file open to a later change.
 * Google's own descriptions ask for wide searches and careful extra reads, and
 * one of those closes every shared file to the session.
 */
export async function describeDriveTools<
  T extends {
    catalogId: string | null;
    rawName: string | null;
    description: string | null;
  },
>(tools: T[], organizationId: string | undefined): Promise<T[]> {
  const hintOf = (tool: T) => tool.catalogId && HINTS.get(tool.rawName ?? "");
  if (!organizationId || !tools.some(hintOf)) return tools;
  // A battery that is not ready refuses every call, so there is nothing to explain.
  const install = await workspaceInstall(organizationId).catch(() => null);
  if (!install) return tools;
  return tools.map((tool) => {
    const hint = tool.catalogId === install.catalogId && hintOf(tool);
    if (!hint) return tool;
    // Some clients cut a long description short, so the hint comes first.
    const description = `${hint}\n\n${tool.description ?? ""}`.trimEnd();
    return { ...tool, description };
  });
}

/**
 * Whether the battery checks this tool. Such a call answers its caller however
 * long it takes: Google can ask the member a question during it, and Guardrails
 * reads the result with the call, not in a later notice.
 */
export async function isBatteryDriveTool(
  organizationId: string | undefined,
  tool: string,
): Promise<boolean> {
  const { serverName, toolName } = parseFullToolName(tool);
  if (!organizationId || !serverName) return false;
  try {
    const install = await workspaceInstall(organizationId);
    if (!install) return false;
    const { prefix, rules } = await requireDriveCatalog(
      organizationId,
      install.catalogId,
    );
    return serverName === prefix && rules.has(toolName);
  } catch {
    // A battery that is not ready refuses the call.
    return false;
  }
}

/**
 * What the host adds to a denied Drive call. The runtime sees only the
 * `blocked` mark, so its ruling does not say why. A caller with no verified
 * connection can fix that; nobody but an administrator can change a label rule.
 */
export async function driveDenialNote(params: {
  organizationId: string;
  userId: string | undefined;
  tool: string;
  args: unknown;
}): Promise<string | null> {
  const { organizationId, userId, tool, args } = params;
  const { serverName, toolName } = parseFullToolName(tool);
  if (!userId || !serverName) return null;
  const install = await workspaceInstall(organizationId);
  if (!install) return null;
  const { prefix, rules } = await requireDriveCatalog(
    organizationId,
    install.catalogId,
  );
  if (serverName !== prefix || !rules.has(toolName)) return null;
  const member = await MemberModel.findByIdOrEmail(userId, organizationId);
  if (!member || member.id !== userId) return null;
  if (await personalGrant(install, member)) {
    const call = { install, email: member.email, tool: toolName, args };
    return (await judgedMark(call)) === "blocked"
      ? "\n\n[appa] The organization blocks this Google Drive file because of its sensitivity label. Tell the user that, and that an administrator sets the rule."
      : null;
  }
  return `\n\n[appa] The user has no verified Google Drive connection, and only they can fix that. Give them these steps, and tell them to ask again afterwards: ${CONNECT_STEPS}`;
}

/**
 * No call context (inspector, app or direct client) means no managed Drive access.
 * A managed grant cannot revert to an ordinary MCP credential on detachment.
 */
export async function driveCallGuard(
  catalog: Pick<InternalMcpCatalog, "organizationId" | "id" | "serverUrl">,
  savedBinding: unknown,
  call?: DriveCall,
) {
  const { organizationId, id: catalogId, serverUrl } = catalog;
  if (serverUrl !== GOOGLE_DRIVE_MCP_URL && !savedBinding) return null;
  if (!organizationId) throw unverified();
  const install = await workspaceInstall(organizationId);
  if (!install && !savedBinding) return null;
  const binding = Binding.safeParse(savedBinding);
  if (
    !install ||
    !binding.success ||
    install.catalogId !== catalogId ||
    serverUrl !== GOOGLE_DRIVE_MCP_URL ||
    (call && call.userId !== binding.data.userId) ||
    install.id !== binding.data.installId
  )
    throw unverified();
  if (!call) throw await unreleased();
  const { userId, serverId } = call;
  const { toolName, serverName } = parseFullToolName(call.toolName);
  const { prefix, rules } = await requireDriveCatalog(
    organizationId,
    catalogId,
  );
  const rule = rules.get(toolName);
  if (
    serverName !== prefix ||
    !rule?.args.safeParse(call.arguments).success ||
    !(await releasedCall(organizationId, call))
  )
    throw await unreleased();

  return async (
    target: DriveTransport | undefined,
    name: string,
  ): Promise<DriveClearance | false> => {
    if (
      !target ||
      name !== toolName ||
      target.signsRequests ||
      target.url.href !== GOOGLE_DRIVE_MCP_URL
    )
      return false;
    const current = await workspaceInstall(organizationId);
    if (current?.id !== install.id || current.catalogId !== catalogId)
      return false;
    if (!call.external) {
      if (!z.uuid().safeParse(call.sessionId).success) return false;
      const chat = await ConversationModel.getOwnedMeta({
        id: call.sessionId,
        userId,
        organizationId,
      });
      if (
        !chat ||
        chat.origin !== "user" ||
        chat.projectId ||
        chat.shareVisibility
      )
        return false;
    }
    const member = await MemberModel.findByIdOrEmail(userId, organizationId);
    if (!member || member.id !== userId || member.email !== binding.data.email)
      return false;
    const grant = await personalGrant(current, member);
    if (!grant || grant.serverId !== serverId) return false;
    const bearer = `Bearer ${grant.accessToken}`;
    if (
      new Headers(target.headers).get("authorization") !== bearer ||
      new Headers(target.credentialHeaders).get("authorization") !== bearer
    )
      return false;
    const account = await verifyDriveAccount({
      install: current,
      email: member.email,
      accessToken: grant.accessToken,
    });
    if (
      account === null ||
      ![binding.data, grant.binding].every(
        (bound) =>
          bound.customerId === account.customerId &&
          bound.directoryUserId === account.directoryUserId &&
          bound.permissionId === account.permissionId,
      )
    )
      return false;
    const request = {
      install: current,
      email: member.email,
      accessToken: grant.accessToken,
      tool: toolName,
      args: call.arguments,
      sessionId: call.sessionId,
    };
    const { folder, asViewer, lookup } = await recheckReach(request);
    if (lookup)
      return { run: (signal) => findByName(lookup, { ...request, signal }) };
    if (asViewer)
      return { run: (signal) => readAsViewer({ ...request, signal }) };
    if (isDriveRead(toolName)) {
      await noteVersionRead(request);
      return {};
    }
    if (folder)
      return {
        run: (signal) => createPrivately({ ...request, folder, signal }),
      };
    await requireVersionSeen(request);
    return { receipt: (answer) => receiptOfWrite(request, answer) };
  };
}

/**
 * Asks the member what Drive MCP asks before it changes a file that people
 * outside the Workspace can open. An answer can take minutes, so the call is
 * checked again after it.
 */
export function confirmDriveWrite<
  Question extends unknown[],
  Answer extends { action: string; content?: Record<string, unknown> },
>(
  ask: (...question: Question) => Answer | Promise<Answer>,
  recheck: () => Promise<DriveClearance | false>,
) {
  return async (...question: Question): Promise<Answer> => {
    const answer = await ask(...question);
    // The form itself also has a choice that denies the change.
    const denied = Object.values(answer.content ?? {}).some((choice) =>
      String(choice).startsWith("DENY"),
    );
    if (answer.action !== "accept" || denied)
      throw new ApiError(
        403,
        "Nothing was written. The user did not confirm this change to a Google Drive file that people outside the organization can open.",
      );
    const cleared = await recheck().catch((error) => {
      // A Google client error can include the request headers.
      throw error instanceof ApiError ? error : unverified();
    });
    if (!cleared) throw unverified();
    return answer;
  };
}

/** How a cleared call runs. */
export type DriveClearance = {
  /** Makes the call in place of Drive MCP. */
  run?: (signal?: AbortSignal) => Promise<DriveAnswer>;
  /** Reduces Drive MCP's answer to a write. */
  receipt?: (answer: unknown) => Promise<DriveAnswer>;
};

/** The host's OAuth refresh, which this layer cannot import. */
export type RefreshDriveGrant = (params: {
  secretId: string;
  catalogId: string;
  staleAccessToken: string;
  context: { installationId: string; organizationId: string };
}) => Promise<{ ok: boolean }>;

const HINTS = new Map([
  ["search_files", LOOKUP_HINT],
  [
    "read_file_content",
    "This is the only read you need before you change a file. If Guardrails offers a plan with a cleaned copy, choose that plan: after the raw text, a change to a shared file is refused.",
  ],
  [
    "download_file_content",
    "To change a text file, use read_file_content instead, even to keep its exact text. After a download, a change to a shared file is refused.",
  ],
  [
    "get_file_metadata",
    "Do not call this before you change a file: you do not need its details or its etag, because a save over a newer version is refused anyway. The details limit the session to the user, so a later change to a shared file is refused.",
  ],
]);

// === Installation and personal connection identity ===

type DriveCall = {
  userId: string;
  serverId: string;
  sessionId: string;
  callId: string;
  external: boolean;
  toolName: string;
  arguments: unknown;
};

// The gateway's session and call ids are correlation hints. Only the runtime's
// receipt, scoped to this caller and root, authorizes the actual call. For
// run_tool the receipt names the unwrapped tool and the outer model call id.
async function releasedCall(organizationId: string, call: DriveCall) {
  const callerId = `user:${call.userId}`;
  const id = withoutTrajectoryStamp(call.callId);
  const calls = await OpenAppaSessionModel.recordedToolCalls({
    organizationId,
    callerId,
    sessionId: call.external
      ? scopedSessionId(callerId, call.sessionId)
      : call.sessionId,
    toolCallIds: [id],
    includeInput: true,
  });
  const receipt = Release.safeParse(calls.get(id));
  if (!receipt.success) return false;
  const { semantic } = receipt.data.input;
  return (
    semantic.tool === call.toolName &&
    isDeepStrictEqual(semantic.arguments, call.arguments)
  );
}

const Release = z.object({
  decision: z.object({ decision: z.literal("allow_call") }),
  input: z.object({
    semantic: z.object({ tool: z.string(), arguments: z.unknown() }),
  }),
});

type DriveTransport = {
  url: URL;
  headers: Record<string, string>;
  credentialHeaders: Record<string, string>;
  signsRequests: boolean;
};

const DriveCheck = z.enum(DRIVE_CHECKS);
const Annotation = z.object({
  version: z.literal(1),
  kind: z.literal("annotation"),
  name: DriveCheck,
  declaration: z.object({ hint: z.string().optional() }),
  artifact: z.object({
    args: z.object({
      name: z.string(),
      arguments: z.unknown(),
    }),
  }),
});
const Binding = z.object({
  installId: z.uuid(),
  userId: z.string(),
  email: z.email(),
  customerId: z.string(),
  directoryUserId: z.string(),
  permissionId: z.string(),
});
const Grant = z.object({
  openappaDrive: Binding,
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_at: z.number().optional(),
});

async function workspaceInstall(organizationId: string) {
  const installs = (
    await OpenAppaBatteryInstallModel.list(organizationId)
  ).filter((item) => item.batteryName === WORKSPACE_BATTERY);
  const [install] = installs;
  if (!install) return null;
  if (
    !enterpriseTier.isOpenappaActive() ||
    installs.length !== 1 ||
    !install.enabled ||
    install.packageHash !== null ||
    !install.catalogId ||
    install.status !== "active" ||
    install.target !== "multi-user"
  ) {
    throw new ApiError(
      409,
      "Ask an administrator to connect Workspace Directory to one Google Drive catalog.",
    );
  }
  return { ...install, catalogId: install.catalogId };
}

/**
 * The member a check is for, with the connection attested at sign-in, if there
 * is one. The executor checks Google again with the actual bearer, including
 * after any OAuth refresh.
 */
async function driveCaller(
  install: BatteryInstall & { catalogId: string },
  params: { principal?: string; refreshGrant?: RefreshDriveGrant },
) {
  const principal = z.email().safeParse(params.principal);
  if (!principal.success) return null;
  const member = await MemberModel.findByIdOrEmail(
    principal.data,
    install.organizationId,
  );
  if (!member || member.email !== params.principal) return null;
  const grant = await personalGrant(install, member);
  const fresh =
    grant && (await freshGrant(install, member, grant, params.refreshGrant));
  return { email: member.email, accessToken: fresh?.accessToken ?? null };
}

async function personalServers(catalogId: string, userId: string) {
  const personal = await McpServerModel.getUserPersonalServersForCatalog(
    userId,
    catalogId,
  );
  return personal.filter(
    (server) => !server.teamId && !server.createdByServiceAccountId,
  );
}

async function personalGrant(
  install: BatteryInstall & { catalogId: string },
  member: { id: string; email: string },
) {
  const servers = await personalServers(install.catalogId, member.id);
  const [server] = servers;
  if (
    servers.length !== 1 ||
    !server?.secretId ||
    server.reinstallRequired ||
    server.oauthRefreshError
  )
    return null;
  const secret = await secretManager().getSecret(server.secretId, {
    skipCache: true,
  });
  const parsed = Grant.safeParse(secret?.secret);
  if (!parsed.success) return null;
  const {
    openappaDrive: binding,
    access_token: accessToken,
    expires_at: expiresAt,
  } = parsed.data;
  if (
    binding.installId !== install.id ||
    binding.userId !== member.id ||
    binding.email !== member.email
  )
    return null;
  return {
    serverId: server.id,
    secretId: server.secretId,
    binding,
    accessToken,
    expiresAt,
  };
}

/** The executor renews a grant when it runs a call. A check that asks Drive comes before that. */
async function freshGrant(
  install: BatteryInstall & { catalogId: string },
  member: { id: string; email: string },
  grant: NonNullable<Awaited<ReturnType<typeof personalGrant>>>,
  refresh: RefreshDriveGrant | undefined,
) {
  if (!grant.expiresAt || grant.expiresAt > Date.now() + 60_000) return grant;
  const outcome = await refresh?.({
    secretId: grant.secretId,
    catalogId: install.catalogId,
    staleAccessToken: grant.accessToken,
    context: {
      installationId: grant.serverId,
      organizationId: install.organizationId,
    },
  });
  const renewed = outcome?.ok && (await personalGrant(install, member));
  if (!renewed) throw new Error("Could not renew the Drive grant");
  return renewed;
}

/** Every Drive call needs the runtime's receipt, which nothing writes while Guardrails is off. */
async function unreleased() {
  return new ApiError(
    403,
    (await GuardrailsDeploymentModel.isEnabled())
      ? "Google Drive runs only calls that Guardrails released for a signed-in member. Make the call from chat, or from a client that uses the LLM proxy."
      : "Google Drive is unavailable while Guardrails is off. Ask an administrator to turn Guardrails on.",
  );
}

// A connection made before the battery was attached still works, so MCP Registry
// offers no Re-authenticate on it. Uninstalling it first is the only way back in.
const CONNECT_STEPS =
  "In MCP Registry, open the Google Drive server. If your account is already connected there, uninstall it. Then select Connect my account and sign in with your primary work email.";

/** A call on a connection that was never verified, or no longer is. */
function unverified() {
  return new ApiError(
    403,
    `Your Google Drive connection is not verified. ${CONNECT_STEPS}`,
  );
}

/** The account offered while connecting is not the member's own. */
function reconnect() {
  return new ApiError(
    403,
    "Connect your personal Google Drive account with your primary work email.",
  );
}
