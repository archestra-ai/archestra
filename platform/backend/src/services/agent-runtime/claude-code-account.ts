import { randomUUID } from "node:crypto";
import { runtimeSupportsClaudeSubscription } from "@archestra/shared";
import { z } from "zod";
import logger from "@/logging";
import {
  AgentRunModel,
  AgentWorkspaceModel,
  EnvironmentModel,
  OrganizationModel,
} from "@/models";
import ClaudeCodeAccountModel from "@/models/claude-code-account";
import { secretManager } from "@/secrets-manager";
import {
  AgentRuntimeCredentialsRequiredError,
  ApiError,
  type ResolvedAgentRuntime,
} from "@/types";
import type { ClaudeCodeAccountStatus } from "@/types/claude-code-account";
import { decryptSecretValue, encryptSecretValue } from "@/utils/crypto";
import { resolveAgentRuntimeBackendDriver } from "./backends";
import { claudeCodeOAuth } from "./claude-code-oauth";

/** Personal account credentials use the same secret backend as other runtime
 * credentials. The flow ID fences asynchronous completion across replicas. */
class ClaudeCodeAccountManager {
  async status(
    params: AccountSubject & { inspectFlow?: boolean },
  ): Promise<ClaudeCodeAccountStatus> {
    const owner = await this.resolveOwner(params);
    const account = await ClaudeCodeAccountModel.find(owner);
    const flow = await ClaudeCodeAccountModel.flow(owner);
    if (flow && !isExpired(flow.expiresAt)) {
      if (flow.failed || !flow.oauth)
        return { state: "failed", flowId: flow.flowId };
      if (flow.completionStarted)
        return { state: "connecting", flowId: flow.flowId };
      return {
        state: "awaiting_code",
        flowId: flow.flowId,
        ...(params.inspectFlow === false
          ? {}
          : {
              authorizationUrl: claudeCodeOAuth.authorizationUrl(
                readOAuth(flow.oauth),
              ),
            }),
      };
    }
    if (account)
      return {
        state: isExpired(account.expiresAt) ? "expired" : "connected",
        expiresAt: account.expiresAt,
      };
    return { state: flow ? "failed" : "disconnected" };
  }

  /**
   * Whether the person has a Claude subscription stored: one they connected,
   * also while it has expired and needs connecting again.
   */
  async hasAccount(params: UserAccountOwner): Promise<boolean> {
    return !!(await ClaudeCodeAccountModel.find({
      organizationId: params.organizationId,
      userId: params.userId,
    }));
  }

  async start(params: AccountSubject): Promise<ClaudeCodeAccountStatus> {
    const owner = await this.resolveOwner(params);
    const oauth = claudeCodeOAuth.create();
    const flowId = randomUUID();
    await ClaudeCodeAccountModel.startFlow({
      owner,
      flow: {
        flowId,
        oauth: {
          state: oauth.state,
          verifier: encryptSecretValue({ verifier: oauth.verifier }),
        },
      },
    });
    return {
      state: "awaiting_code",
      flowId,
      authorizationUrl: claudeCodeOAuth.authorizationUrl(oauth),
    };
  }

  async complete(
    params: AccountSubject & { flowId: string; code?: string },
  ): Promise<ClaudeCodeAccountStatus> {
    const owner = await this.resolveOwner(params);
    const flow = await ClaudeCodeAccountModel.flow(owner);
    if (
      !flow ||
      flow.flowId !== params.flowId ||
      isExpired(flow.expiresAt) ||
      flow.failed ||
      !flow.oauth
    )
      throw new ApiError(
        409,
        "This sign-in has expired. Start Claude Code sign-in again.",
      );
    if (flow.completionStarted)
      return { state: "connecting", flowId: params.flowId };
    const oauth = readOAuth(flow.oauth);
    const code = claudeCodeOAuth.parseCode({
      code: params.code ?? "",
      state: oauth.state,
    });
    if (
      !(await ClaudeCodeAccountModel.claimFlow({
        owner,
        flowId: params.flowId,
      }))
    )
      throw new ApiError(
        409,
        "This sign-in was already submitted or replaced. Check its status or start again.",
      );
    let secretId: string | null = null;
    let stored = false;
    try {
      const { token, expiresAt } = await claudeCodeOAuth.exchange({
        ...oauth,
        code,
      });
      if (!token)
        throw new ApiError(502, "Claude did not return a subscription token");
      secretId ??= (
        await secretManager().createSecret(
          { value: token },
          "claude-code-account",
        )
      ).id;
      const saved = await ClaudeCodeAccountModel.complete({
        owner,
        flowId: params.flowId,
        secretId,
        metadata: {
          expiresAt,
          models: [],
        },
      });
      if (!saved)
        throw new ApiError(
          409,
          "This sign-in was replaced or disconnected. Start again.",
        );
      stored = true;
      await this.deleteSecret(saved.previousSecretId);
      return {
        state: "connected",
        expiresAt,
      };
    } catch (error) {
      await ClaudeCodeAccountModel.failFlow({ owner, flowId: params.flowId });
      throw error;
    } finally {
      if (!stored) await this.deleteSecret(secretId);
    }
  }

  async models(params: AccountOwner) {
    const owner = await this.placement(params);
    const account = await ClaudeCodeAccountModel.find(owner);
    return {
      models:
        account?.secretId && !isExpired(account.expiresAt)
          ? await claudeCodeOAuth.models(await this.readToken(account.secretId))
          : [],
    };
  }

  async disconnect(params: AccountSubject): Promise<ClaudeCodeAccountStatus> {
    const owner = await this.resolveOwner(params);
    // Delete the connection first: neither a cached secret nor a late flow may
    // authorize a new run. Existing runs keep their already-issued credential.
    const { account } = await ClaudeCodeAccountModel.delete(owner);
    await this.deleteSecret(account?.secretId ?? null);
    return { state: "disconnected" };
  }

  async requireConnection(
    params: AccountOwner & { runtimeScope: string },
  ): Promise<string> {
    const owner = await this.placement(params);
    if (owner.namespace !== params.runtimeScope)
      throw new ApiError(
        409,
        "The Agent environment changed. Start the run again.",
      );
    const account = await ClaudeCodeAccountModel.find(owner);
    if (!account?.secretId || isExpired(account.expiresAt))
      throw new AgentRuntimeCredentialsRequiredError(params.runtime.agentId, [
        {
          key: "CLAUDE_CODE_ACCOUNT",
          label: "Claude Code account",
          description:
            "Sign in with your own Claude account in the native runtime.",
        },
      ]);
    return this.readToken(account.secretId);
  }

  /**
   * Resolve the connected Claude subscription token for an Agent Runtime run's
   * one-off virtual key. The key must belong to an open run, or to the current
   * turn of a retained workspace, for the acting user and agent; otherwise
   * returns null so non-run passthrough keys cannot resolve the stored token.
   */
  async resolveProxyToken(params: {
    virtualKeyId: string;
    organizationId: string;
    userId: string;
    agentId?: string;
  }): Promise<string | null> {
    if (!params.agentId) return null;
    const open = await this.isKeyOfOpenRun({
      virtualKeyId: params.virtualKeyId,
      organizationId: params.organizationId,
      agentId: params.agentId,
      actorKind: "user",
      actorId: params.userId,
    });
    if (!open) return null;
    const account = await ClaudeCodeAccountModel.find({
      organizationId: params.organizationId,
      userId: params.userId,
    });
    if (!account?.secretId || isExpired(account.expiresAt)) {
      throw new ApiError(
        401,
        "Your Claude Code subscription is not connected or has expired. Reconnect your Claude account and try again.",
      );
    }
    return this.readToken(account.secretId);
  }

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  /**
   * The same for a run a service account started: the Claude subscription
   * token of the person the account acts on behalf of for this agent, whom
   * `onBehalfOfUserId` names. The caller reads the delegation there on every
   * call, so revoking or pausing it stops the run's next model request. Null
   * when the key is not that of an open run of the account.
   */
  async resolveDelegatedProxyToken(params: {
    virtualKeyId: string;
    organizationId: string;
    serviceAccountId: string;
    agentId?: string;
    /** The person an active delegation for the agent names, or null. */
    onBehalfOfUserId: () => Promise<string | null>;
  }): Promise<string | null> {
    if (!params.agentId) return null;
    const open = await this.isKeyOfOpenRun({
      virtualKeyId: params.virtualKeyId,
      organizationId: params.organizationId,
      agentId: params.agentId,
      actorKind: "serviceAccount",
      actorId: params.serviceAccountId,
    });
    if (!open) return null;
    const userId = await params.onBehalfOfUserId();
    if (!userId) {
      throw new ApiError(
        403,
        "This service account no longer acts on behalf of a person for this agent, so the run cannot use their Claude subscription. They can approve it again under Account → Acting on your behalf.",
      );
    }
    const account = await ClaudeCodeAccountModel.find({
      organizationId: params.organizationId,
      userId,
    });
    if (!account?.secretId || isExpired(account.expiresAt)) {
      throw new ApiError(
        401,
        "The Claude subscription of the person this service account acts on behalf of is not connected or has expired. They need to reconnect their Claude account.",
      );
    }
    return this.readToken(account.secretId);
  }
  // SPDX-SnippetEnd

  /**
   * Whether a virtual key is that of an open run of the agent by the actor,
   * or of the current turn of a workspace the actor still retains.
   */
  private async isKeyOfOpenRun(params: {
    virtualKeyId: string;
    organizationId: string;
    agentId: string;
    actorKind: "user" | "serviceAccount";
    actorId: string;
  }): Promise<boolean> {
    const run = await AgentRunModel.findByVirtualApiKeyId(params.virtualKeyId);
    if (
      !run ||
      run === "ambiguous" ||
      run.organizationId !== params.organizationId ||
      run.actorKind !== params.actorKind ||
      (params.actorKind === "user"
        ? run.actorUserId !== params.actorId
        : run.actorId !== params.actorId) ||
      run.agentId !== params.agentId
    ) {
      return false;
    }
    if (run.endedAt === null) return true;
    const workspace = await AgentWorkspaceModel.findByWorkloadName(
      run.workloadName,
    );
    return Boolean(
      workspace &&
      workspace.organizationId === run.organizationId &&
      workspace.agentId === run.agentId &&
      workspace.actorKind === params.actorKind &&
      workspace.actorId === params.actorId &&
      (workspace.activeTaskId === run.taskId ||
        workspace.lastTaskId === run.taskId) &&
      (workspace.state === "idle" || workspace.state === "active") &&
      workspace.expiresAt.getTime() > Date.now(),
    );
  }

  private async resolveOwner(params: AccountSubject) {
    if ("runtime" in params) return this.placement(params);
    return {
      organizationId: params.organizationId,
      userId: params.userId,
    };
  }

  private async placement(params: AccountOwner) {
    if (!runtimeSupportsClaudeSubscription(params.runtime))
      throw new ApiError(
        400,
        "Claude subscriptions are only available in a runtime that runs Claude Code.",
      );
    const [organization, environment] = await Promise.all([
      OrganizationModel.getById(params.runtime.organizationId),
      params.runtime.environmentId
        ? EnvironmentModel.findByIdForOrganization(
            params.runtime.environmentId,
            params.runtime.organizationId,
          )
        : null,
    ]);
    const namespace = resolveAgentRuntimeBackendDriver(
      params.runtime.backend,
    ).resolveRuntimeScope({
      agentScope: params.runtime.runtimeNamespace,
      environmentScope: environment?.namespace,
      organizationRuntimeScope: organization?.agentRuntimeNamespace,
      organizationScope: organization?.defaultEnvironmentNamespace,
    });
    return {
      organizationId: params.runtime.organizationId,
      userId: params.userId,
      agentId: params.runtime.agentId,
      namespace,
    };
  }

  private async readToken(secretId: string) {
    const secret = await secretManager().getSecret(secretId, {
      skipCache: true,
    });
    const result = TokenSchema.safeParse(secret?.secret.value);
    if (!result.success)
      throw new ApiError(
        409,
        "The Claude Code credential is unavailable. Reconnect your account.",
      );
    return result.data;
  }

  private async deleteSecret(secretId: string | null) {
    if (!secretId) return;
    try {
      await secretManager().deleteSecret(secretId);
    } catch {
      logger.warn("Could not remove a disconnected Claude Code secret");
    }
  }
}

export const claudeCodeAccountManager = new ClaudeCodeAccountManager();

type AccountOwner = { runtime: ResolvedAgentRuntime; userId: string };
type UserAccountOwner = { organizationId: string; userId: string };
type AccountSubject = AccountOwner | UserAccountOwner;
const TokenSchema = z
  .string()
  .min(32)
  .max(8192)
  .regex(/^sk-ant-oat[0-9]+-[A-Za-z0-9_-]+$/);
function readOAuth(
  oauth: { state: string; verifier: { __encrypted: string } } | undefined,
) {
  if (!oauth) throw new ApiError(409, "Start Claude Code sign-in again.");
  const { verifier } = decryptSecretValue(oauth.verifier);
  if (typeof verifier !== "string")
    throw new ApiError(409, "Start Claude Code sign-in again.");
  return { state: oauth.state, verifier };
}
function isExpired(date: Date | string | null) {
  return date !== null && new Date(date).getTime() <= Date.now();
}
