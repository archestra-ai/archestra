import type { Readable } from "node:stream";
import {
  companyAccountWords,
  createPaginatedResponseSchema,
  PaginationQuerySchema,
  RouteId,
  SubscriptionCredentialKindSchema,
} from "@archestra/shared";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { A2AError, A2AErrorKind } from "@/agents/a2a/a2a-base";
import {
  getAgentTypePermissionChecker,
  requireAgentModifyPermission,
  userHasPermission,
} from "@/auth";
import {
  actorFromUserId,
  isServiceAccountUserId,
  serviceAccountUserId,
} from "@/auth/service-account-user-id";
import logger from "@/logging";
import {
  AgentModel,
  AgentRunModel,
  AgentWorkspaceModel,
  ProjectAccessModel,
  ProjectModel,
  ScheduleTriggerRunModel,
  SessionModel,
} from "@/models";
import {
  decideRuntimeHitlReview,
  readRuntimeHitlReview,
} from "@/openappa/runtime-hitl-review";
import {
  BulkDeleteBodySchema,
  BulkIdsSchema,
  BulkOutcomeSchema,
  runBulk,
} from "@/routes/bulk-route";
import { AGENT_WORKSPACE_TRANSFER_PREFIX } from "@/routes/route-paths";
import {
  missingPersonalSubscription,
  withResolvedClaudeAccount,
  withRuntimeAccountRule,
} from "@/services/agent-runtime/account-resolution";
import { agentRunAttachmentsSchema } from "@/services/agent-runtime/agent-run-attachments";
import {
  isAnyAgentRuntimeBackendDriverEnabled,
  resolveAgentRuntimeBackendDriver,
} from "@/services/agent-runtime/backends";
import { claudeCodeAccountManager } from "@/services/agent-runtime/claude-code-account";
import {
  deleteAgentRuntimeCredential,
  preflightAgentRuntimeCredentials,
  setAgentRuntimeCredential,
} from "@/services/agent-runtime/credentials";
import { getResolvedAgentRuntimeModelCompatibility } from "@/services/agent-runtime/model-compatibility";
import {
  resolveAgentRuntime,
  resolveStoredRunRuntime,
  unknownAgentRuntimeOptionReason,
} from "@/services/agent-runtime/pod-run";
import {
  runAccountBindProblem,
  runSetsOwnClaudeToken,
} from "@/services/agent-runtime/preflight";
import { agentRunReconciler } from "@/services/agent-runtime/reconciler";
import {
  createAgentRunAccessChecker,
  mayAttachAgentRun,
  mayReadAgentRunOutput,
} from "@/services/agent-runtime/run-access";
import {
  organizationAgentRuntimeTiers,
  resolveAgentRunLimits,
} from "@/services/agent-runtime/runtime-tiers";
import {
  cancelDetachedAgentTask,
  startDetachedAgentTask,
} from "@/services/agent-runtime/start-task";
import {
  clearAgentRuntimeAccountChoice,
  getAgentRuntimeAccount,
  saveAgentRuntimeAccountChoice,
  storedAgentRuntimeAccountChoice,
} from "@/services/agent-runtime/user-account";
import { accessAgentWorkspaceFile } from "@/services/agent-runtime/workspace-files";
import {
  deleteAgentWorkspace,
  deleteFinishedRunWorkspace,
} from "@/services/agent-runtime/workspace-lifecycle";
import {
  ticketPath,
  WORKSPACE_TRANSFER_TICKET_TTL_MS,
  workspaceTransferTickets,
} from "@/services/agent-runtime/workspace-transfers";
import { assertPersonalSubscriptionAllowed } from "@/services/integration-overrides";
import { ResourcePermissions } from "@/services/resource-permissions";
import {
  type Agent,
  AgentRunLimitsRequestSchema,
  AgentRunOpenappaReviewSchema,
  type AgentRunSession,
  AgentRunSessionResponseSchema,
  type AgentRunStartupProgress,
  ApiError,
  constructResponseSchema,
  DecideAgentRunOpenappaReviewSchema,
  DecidedAgentRunOpenappaReviewSchema,
  GetAgentRunResponseSchema,
  MissingAgentRuntimeCredentialSchema,
  type ResolvedAgentRuntime,
  SelectAgentRunListItemSchema,
  SelectAgentRunSessionSchema,
  StartAgentRunResponseSchema,
  UpdateAgentRunSchema,
} from "@/types";
import {
  type AgentRuntimeAccount,
  AgentRuntimeAccountSchema,
  UpdateAgentRuntimeAccountSchema,
} from "@/types/agent-runtime-user-account";
import {
  AgentWorkspaceFileRequestSchema,
  AgentWorkspaceFileResultSchema,
} from "@/types/agent-workspace-file";
import {
  StartedWorkspaceTransferSchema,
  StartWorkspaceTransferSchema,
  WorkspaceFinalizeResultSchema,
} from "@/types/agent-workspace-transfer";
import {
  ClaudeCodeAccountSchema,
  ClaudeCodeModelsSchema,
} from "@/types/claude-code-account";

const agentRuntimeRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.addHook("preHandler", async () => {
    if (!isAnyAgentRuntimeBackendDriverEnabled())
      throw new ApiError(404, "Not found");
  });

  fastify.get(
    "/api/agent-runs/:taskId/workspace/files",
    {
      schema: {
        operationId: RouteId.ReadAgentWorkspaceFile,
        tags: ["Agents"],
        description:
          "Read a bounded file from the caller's retained runtime workspace",
        params: z.object({ taskId: z.string().uuid() }),
        querystring: AgentWorkspaceFileRequestSchema.options[0].omit({
          operation: true,
        }),
        response: constructResponseSchema(AgentWorkspaceFileResultSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await accessAgentWorkspaceFile({
          actor: {
            ...actorFromUserId(request.user.id),
            organizationId: request.organizationId,
          },
          taskId: request.params.taskId,
          request: { operation: "read", path: request.query.path },
        }),
      ),
  );

  fastify.delete(
    "/api/agent-runs/:taskId/workspace",
    {
      schema: {
        operationId: RouteId.DeleteAgentWorkspace,
        tags: ["Agents"],
        description:
          "Permanently delete an owned idle workspace and its files; saved transcripts remain available",
        params: z.object({ taskId: z.string().uuid() }),
        response: constructResponseSchema(
          z.object({ state: z.literal("deleted") }),
        ),
      },
    },
    async (request, reply) => {
      const result = await deleteAgentWorkspace({
        actor: {
          ...actorFromUserId(request.user.id),
          organizationId: request.organizationId,
        },
        taskId: request.params.taskId,
      });
      request.auditBefore = { workspaceState: result.previousState };
      request.auditAfter = { workspaceState: result.state };
      return reply.send({ state: result.state });
    },
  );

  fastify.put(
    "/api/agent-runs/:taskId/workspace/files",
    {
      bodyLimit: 6 * 1024 * 1024,
      schema: {
        operationId: RouteId.WriteAgentWorkspaceFile,
        tags: ["Agents"],
        description:
          "Write a bounded file in the caller's retained runtime workspace",
        params: z.object({ taskId: z.string().uuid() }),
        body: AgentWorkspaceFileRequestSchema.options[1].omit({
          operation: true,
        }),
        response: constructResponseSchema(AgentWorkspaceFileResultSchema),
      },
    },
    async (request, reply) => {
      const result = await accessAgentWorkspaceFile({
        actor: {
          ...actorFromUserId(request.user.id),
          organizationId: request.organizationId,
        },
        taskId: request.params.taskId,
        request: { operation: "write", ...request.body },
      });
      request.auditBefore = {
        workspaceFile: { path: request.body.path, writeApplied: false },
      };
      request.auditAfter = {
        workspaceFile: {
          path: result.path,
          writeApplied: true,
          size: result.size,
          sha256: result.sha256,
        },
      };
      return reply.send(result);
    },
  );

  fastify.get(
    "/api/agents/:id/runtime/preflight",
    {
      schema: {
        operationId: RouteId.GetAgentRuntimePreflight,
        description:
          "Report credentials and model compatibility the current user needs before this Agent can execute delegated work in its runtime",
        tags: ["Agents"],
        params: z.object({ id: z.string().uuid() }),
        querystring: z.object({
          runtimeOption: z
            .string()
            .optional()
            .describe(
              "One of the agent's alternative runtimes by name, to check a run that will pick it. Omit for the agent's own runtime.",
            ),
        }),
        response: constructResponseSchema(
          z.object({
            ready: z.boolean(),
            configured: z.array(z.string()),
            missing: z.array(MissingAgentRuntimeCredentialSchema),
            misconfigured: z.array(MissingAgentRuntimeCredentialSchema),
            incompatible: z.string().nullable(),
            /** Why the account the caller's runs use cannot run. */
            accountError: z.string().nullable(),
            /**
             * Whether the caller can fix `accountError` by choosing their
             * account again; otherwise it is the agent's account or lock.
             */
            accountErrorFromChoice: z.boolean(),
            /**
             * Whether `accountError` is that the account in effect has no
             * model it can run: the caller fixes it by picking one, of their
             * subscription or of the company API key's connection.
             */
            accountErrorFromModel: z.boolean(),
            /**
             * Whether `accountError` is that the company API key has no
             * connection: none is set or chosen, and the organization's
             * default gives none this runtime can run. The caller fixes it
             * by choosing one.
             */
            accountErrorFromConnection: z.boolean(),
            /**
             * Whether the company account of the agent's runtime is an
             * enterprise plan, not an API key: the GitHub Copilot CLI. What
             * tells the caller to choose a connection then says "plan".
             */
            companyAccountIsPlan: z.boolean(),
            /**
             * The personal subscription the caller must connect before their
             * runs can start, when that is what `accountError` is about. A
             * Claude subscription is reported under `missing` instead.
             */
            // A union, not `.nullable()`, so the generated client keeps the null.
            missingSubscription: z.union([
              SubscriptionCredentialKindSchema,
              z.null(),
            ]),
          }),
        ),
      },
    },
    async (request, reply) => {
      const { agent, runtime } = await requireReadableAgentRuntime(
        request,
        request.query.runtimeOption,
      );
      const modelCompatibility =
        await getResolvedAgentRuntimeModelCompatibility({
          runtime,
          agent,
          agentId: agent.id,
          organizationId: request.organizationId,
          userId: request.user.id,
        });
      const missingSubscription = modelCompatibility.accountError
        ? null
        : await missingPersonalSubscription({
            account: modelCompatibility.account,
            accountLock: modelCompatibility.accountLock,
            organizationId: request.organizationId,
            userId: request.user.id,
          });
      // What starting a run would refuse once it binds a key: the agent's
      // account lock, or no credential that serves the selected model.
      const bindProblem =
        modelCompatibility.accountError ||
        missingSubscription ||
        !modelCompatibility.compatibility.compatible
          ? null
          : await runAccountBindProblem(
              {
                runtime,
                agent,
                actor: {
                  ...actorFromUserId(request.user.id),
                  organizationId: request.organizationId,
                },
              },
              modelCompatibility,
            );
      const accountError =
        modelCompatibility.accountError ??
        missingSubscription?.message ??
        bindProblem?.message ??
        null;
      const preflight = await preflightAgentRuntimeCredentials({
        runtime,
        organizationId: request.organizationId,
        userId: request.user.id,
        reportAdminOnlyCredentials: true,
        reportOptionalReconnect: true,
        usesClaudeSubscription: modelCompatibility.usesClaudeCodeSubscription,
      });
      if (modelCompatibility.usesClaudeCodeSubscription) {
        const account = await claudeCodeAccountManager.status({
          runtime: withResolvedClaudeAccount(
            runtime,
            modelCompatibility.inputs.runtime,
          ),
          userId: request.user.id,
        });
        if (account.state === "connected")
          preflight.configured.push("CLAUDE_CODE_ACCOUNT");
        else
          preflight.missing.push({
            key: "CLAUDE_CODE_ACCOUNT",
            label: "Claude Code account",
            description:
              "Sign in with your own Claude account in the native runtime.",
          });
      }
      const optionalKeys = new Set(
        (runtime.credentials ?? [])
          .filter((declaration) => !declaration.required)
          .map((declaration) => declaration.key),
      );
      const hasBlockingMissing = preflight.missing.some(
        (entry) => !(entry.reconnect && optionalKeys.has(entry.key)),
      );
      return reply.send({
        ready:
          !hasBlockingMissing &&
          preflight.misconfigured.length === 0 &&
          modelCompatibility.compatibility.compatible &&
          !accountError,
        incompatible: modelCompatibility.compatibility.compatible
          ? null
          : modelCompatibility.compatibility.message,
        accountError,
        accountErrorFromChoice: modelCompatibility.accountErrorFromChoice,
        accountErrorFromModel: modelCompatibility.accountErrorFromModel,
        accountErrorFromConnection:
          modelCompatibility.accountErrorFromConnection ||
          (bindProblem?.fromConnection ?? false),
        companyAccountIsPlan: companyAccountWords(runtime.command?.[0]).plan,
        missingSubscription: missingSubscription?.kind ?? null,
        ...preflight,
      });
    },
  );

  fastify.get(
    "/api/agents/:id/runtime/account",
    {
      schema: {
        operationId: RouteId.GetAgentRuntimeAccount,
        description:
          "The account the caller's runs of this agent use: the agent's own, the caller's choice, the company API key as it resolves for them (its connection and model, and who sets each), and the personal subscription they can use.",
        tags: ["Agents"],
        params: z.object({ id: z.string().uuid() }),
        response: constructResponseSchema(AgentRuntimeAccountSchema),
      },
    },
    async (request) =>
      getAgentRuntimeAccount(await requireUsableAgentRuntime(request)),
  );

  fastify.put(
    "/api/agents/:id/runtime/account",
    {
      schema: {
        operationId: RouteId.UpdateAgentRuntimeAccount,
        description:
          "Choose the account the caller's own runs of this agent use: their personal subscription, or the company API key, with the connection and model of it that the agent and its runtime leave to each person.",
        tags: ["Agents"],
        params: z.object({ id: z.string().uuid() }),
        body: UpdateAgentRuntimeAccountSchema,
        response: constructResponseSchema(AgentRuntimeAccountSchema),
      },
    },
    async (request) => {
      const context = await requireUsableAgentRuntime(request);
      const before = await storedAgentRuntimeAccountChoice({
        agentId: context.agent.id,
        userId: context.userId,
      });
      const after = await saveAgentRuntimeAccountChoice({
        ...context,
        choice: request.body,
      });
      recordAccountChoiceAudit({ request, before, after });
      return after;
    },
  );

  fastify.delete(
    "/api/agents/:id/runtime/account",
    {
      schema: {
        operationId: RouteId.ClearAgentRuntimeAccount,
        description:
          "Forget the caller's account choice for this agent, so their runs follow the agent's default again.",
        tags: ["Agents"],
        params: z.object({ id: z.string().uuid() }),
        response: constructResponseSchema(AgentRuntimeAccountSchema),
      },
    },
    async (request) => {
      const context = await requireUsableAgentRuntime(request);
      const before = await storedAgentRuntimeAccountChoice({
        agentId: context.agent.id,
        userId: context.userId,
      });
      const after = await clearAgentRuntimeAccountChoice(context);
      recordAccountChoiceAudit({ request, before, after });
      return after;
    },
  );

  fastify.get(
    "/api/agents/:id/runtime/claude-code/account",
    {
      schema: {
        operationId: RouteId.GetClaudeCodeAccount,
        tags: ["Agents"],
        params: z.object({ id: z.string().uuid() }),
        response: constructResponseSchema(ClaudeCodeAccountSchema),
      },
    },
    async (request) => {
      const runtime = await requireClaudeAccountRuntime(request);
      return claudeCodeAccountManager.status({
        runtime,
        userId: request.user.id,
      });
    },
  );

  fastify.post(
    "/api/agents/:id/runtime/claude-code/account",
    {
      schema: {
        operationId: RouteId.StartClaudeCodeSignIn,
        tags: ["Agents"],
        params: z.object({ id: z.string().uuid() }),
        response: constructResponseSchema(ClaudeCodeAccountSchema),
      },
    },
    async (request) => {
      const runtime = await requireClaudeAccountRuntime(request);
      // A new Claude Code sign-in is a personal subscription on Anthropic,
      // so it follows that switch. A connected account keeps working.
      await assertPersonalSubscriptionAllowed({
        organizationId: request.organizationId,
        provider: "anthropic",
      });
      const owner = { runtime, userId: request.user.id };
      const before = await claudeCodeAccountManager.status({
        ...owner,
        inspectFlow: false,
      });
      const after = await claudeCodeAccountManager.start(owner);
      request.auditBefore = {
        claudeCodeAccount: {
          state: before.state,
          flowId: before.flowId ?? null,
        },
      };
      request.auditAfter = {
        claudeCodeAccount: { state: after.state, flowId: after.flowId ?? null },
      };
      return after;
    },
  );

  fastify.post(
    "/api/agents/:id/runtime/claude-code/account/complete",
    {
      schema: {
        operationId: RouteId.CompleteClaudeCodeSignIn,
        tags: ["Agents"],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          flowId: z.string().uuid(),
          code: z.string().trim().min(1).max(4096).optional(),
        }),
        response: constructResponseSchema(ClaudeCodeAccountSchema),
      },
    },
    async (request) => {
      const runtime = await requireClaudeAccountRuntime(request);
      const result = await claudeCodeAccountManager.complete({
        runtime,
        userId: request.user.id,
        ...request.body,
      });
      if (result.state === "connected") {
        request.auditBefore = { claudeCodeAccount: { state: "connecting" } };
        request.auditAfter = { claudeCodeAccount: { state: "connected" } };
      } else if (request.body.code) {
        request.auditBefore = {
          claudeCodeAccount: { authorizationSubmitted: false },
        };
        request.auditAfter = {
          claudeCodeAccount: { authorizationSubmitted: true },
        };
      } else {
        request.auditSkip = true;
      }
      return result;
    },
  );

  fastify.delete(
    "/api/agents/:id/runtime/claude-code/account",
    {
      schema: {
        operationId: RouteId.DisconnectClaudeCodeAccount,
        tags: ["Agents"],
        params: z.object({ id: z.string().uuid() }),
        response: constructResponseSchema(ClaudeCodeAccountSchema),
      },
    },
    async (request) => {
      const runtime = await requireClaudeAccountRuntime(request);
      const owner = { runtime, userId: request.user.id };
      const before = await claudeCodeAccountManager.status({
        ...owner,
        inspectFlow: false,
      });
      const after = await claudeCodeAccountManager.disconnect(owner);
      request.auditBefore = {
        claudeCodeAccount: {
          state: before.state,
          flowId: before.flowId ?? null,
        },
      };
      request.auditAfter = {
        claudeCodeAccount: { state: after.state, flowId: after.flowId ?? null },
      };
      return after;
    },
  );

  fastify.get(
    "/api/agent-runtime/claude-code/account",
    {
      schema: {
        operationId: RouteId.GetMyClaudeCodeAccount,
        tags: ["Agents"],
        response: constructResponseSchema(ClaudeCodeAccountSchema),
      },
    },
    async (request) =>
      claudeCodeAccountManager.status({
        organizationId: request.organizationId,
        userId: request.user.id,
      }),
  );

  fastify.post(
    "/api/agent-runtime/claude-code/account",
    {
      schema: {
        operationId: RouteId.StartMyClaudeCodeSignIn,
        tags: ["Agents"],
        response: constructResponseSchema(ClaudeCodeAccountSchema),
      },
    },
    async (request) => {
      // A new Claude Code sign-in is a personal subscription on Anthropic,
      // so it follows that switch. A connected account keeps working.
      await assertPersonalSubscriptionAllowed({
        organizationId: request.organizationId,
        provider: "anthropic",
      });
      const owner = {
        organizationId: request.organizationId,
        userId: request.user.id,
      };
      const before = await claudeCodeAccountManager.status({
        ...owner,
        inspectFlow: false,
      });
      const after = await claudeCodeAccountManager.start(owner);
      request.auditBefore = {
        claudeCodeAccount: {
          state: before.state,
          flowId: before.flowId ?? null,
        },
      };
      request.auditAfter = {
        claudeCodeAccount: { state: after.state, flowId: after.flowId ?? null },
      };
      return after;
    },
  );

  fastify.post(
    "/api/agent-runtime/claude-code/account/complete",
    {
      schema: {
        operationId: RouteId.CompleteMyClaudeCodeSignIn,
        tags: ["Agents"],
        body: z.object({
          flowId: z.string().uuid(),
          code: z.string().trim().min(1).max(4096).optional(),
        }),
        response: constructResponseSchema(ClaudeCodeAccountSchema),
      },
    },
    async (request) => {
      const result = await claudeCodeAccountManager.complete({
        organizationId: request.organizationId,
        userId: request.user.id,
        ...request.body,
      });
      if (result.state === "connected") {
        request.auditBefore = { claudeCodeAccount: { state: "connecting" } };
        request.auditAfter = { claudeCodeAccount: { state: "connected" } };
      } else if (request.body.code) {
        request.auditBefore = {
          claudeCodeAccount: { authorizationSubmitted: false },
        };
        request.auditAfter = {
          claudeCodeAccount: { authorizationSubmitted: true },
        };
      } else {
        request.auditSkip = true;
      }
      return result;
    },
  );

  fastify.delete(
    "/api/agent-runtime/claude-code/account",
    {
      schema: {
        operationId: RouteId.DisconnectMyClaudeCodeAccount,
        tags: ["Agents"],
        response: constructResponseSchema(ClaudeCodeAccountSchema),
      },
    },
    async (request) => {
      const owner = {
        organizationId: request.organizationId,
        userId: request.user.id,
      };
      const before = await claudeCodeAccountManager.status({
        ...owner,
        inspectFlow: false,
      });
      const after = await claudeCodeAccountManager.disconnect(owner);
      request.auditBefore = {
        claudeCodeAccount: {
          state: before.state,
          flowId: before.flowId ?? null,
        },
      };
      request.auditAfter = {
        claudeCodeAccount: { state: after.state, flowId: after.flowId ?? null },
      };
      return after;
    },
  );

  fastify.get(
    "/api/agents/:id/runtime/claude-code/models",
    {
      schema: {
        operationId: RouteId.GetClaudeCodeModels,
        tags: ["Agents"],
        params: z.object({ id: z.string().uuid() }),
        response: constructResponseSchema(ClaudeCodeModelsSchema),
      },
    },
    async (request) => {
      const runtime = await requireClaudeAccountRuntime(request);
      return claudeCodeAccountManager.models({
        runtime,
        userId: request.user.id,
      });
    },
  );

  fastify.put(
    "/api/agents/:id/runtime/credentials/:key",
    {
      schema: {
        operationId: RouteId.SetAgentRuntimeCredential,
        description:
          "Store or replace one credential declared by an Agent's Agent Runtime configuration",
        tags: ["Agents"],
        params: z.object({
          id: z.string().uuid(),
          key: z.string().min(1).max(128),
        }),
        body: z.object({ value: z.string().min(1).max(20_000) }),
        response: constructResponseSchema(
          z.object({ configured: z.literal(true) }),
        ),
      },
    },
    async (request, reply) => {
      const { agent, runtime, declaration } =
        await requireRuntimeDeclaringCredential(request, request.params.key);
      if (declaration.scope === "shared") {
        if (declaration.credentialId) {
          await requireRuntimeCredentialAdmin(request);
          const before = await preflightAgentRuntimeCredentials({
            runtime,
            organizationId: request.organizationId,
            userId: request.user.id,
          });
          request.auditBefore = {
            runtimeConnection: {
              credentialId: declaration.credentialId,
              configured: before.configured.includes(declaration.key),
            },
          };
          request.auditAfter = {
            runtimeConnection: {
              credentialId: declaration.credentialId,
              configured: true,
            },
          };
        } else {
          await requireWritableAgent({ request, agent });
        }
      } else {
        request.auditSkip = true;
      }
      await setAgentRuntimeCredential({
        runtime,
        organizationId: request.organizationId,
        userId: request.user.id,
        key: declaration.key,
        value: request.body.value,
      });
      return reply.send({ configured: true as const });
    },
  );

  fastify.delete(
    "/api/agents/:id/runtime/credentials/:key",
    {
      schema: {
        operationId: RouteId.DeleteAgentRuntimeCredential,
        description:
          "Remove one stored Agent Runtime credential value without changing its declaration",
        tags: ["Agents"],
        params: z.object({
          id: z.string().uuid(),
          key: z.string().min(1).max(128),
        }),
        response: constructResponseSchema(z.object({ deleted: z.boolean() })),
      },
    },
    async (request, reply) => {
      const { agent, runtime, declaration } =
        await requireRuntimeDeclaringCredential(request, request.params.key);
      if (declaration.scope === "shared") {
        if (declaration.credentialId) {
          await requireRuntimeCredentialAdmin(request);
          request.auditBefore = {
            runtimeConnection: {
              credentialId: declaration.credentialId,
              configured: true,
            },
          };
          request.auditAfter = {
            runtimeConnection: {
              credentialId: declaration.credentialId,
              configured: false,
            },
          };
        } else {
          await requireWritableAgent({ request, agent });
        }
      } else {
        request.auditSkip = true;
      }
      const result = await deleteAgentRuntimeCredential({
        runtime,
        organizationId: request.organizationId,
        userId: request.user.id,
        key: declaration.key,
      });
      if (!result.deleted) {
        throw new ApiError(404, "Credential is not configured");
      }
      return reply.send({ deleted: true });
    },
  );

  fastify.get(
    "/api/agents/:id/runs",
    {
      schema: {
        operationId: RouteId.GetAgentRuns,
        description:
          "List Agent Runtime runs created by delegated tasks for this Agent",
        tags: ["Agents"],
        params: z.object({ id: z.string().uuid() }),
        querystring: z.object({
          failedSince: z
            .string()
            .datetime({ offset: true })
            .optional()
            .describe(
              "Only turns that failed at or after this time, most recent failure first. Includes failed earlier turns of a session, which the default listing leaves out.",
            ),
          limit: z.coerce
            .number()
            .int()
            .min(1)
            .max(500)
            .optional()
            .describe("Return at most this many runs. Unbounded when omitted."),
        }),
        response: constructResponseSchema(
          z.array(SelectAgentRunListItemSchema),
        ),
      },
    },
    async (request, reply) => {
      await requireReadableAgent(request);
      const runs = await AgentRunModel.listForAgent({
        agentId: request.params.id,
        organizationId: request.organizationId,
        failedSince: request.query.failedSince
          ? new Date(request.query.failedSince)
          : undefined,
        limit: request.query.limit,
      });
      const canAttach = createAgentRunAccessChecker({
        userId: request.user.id,
        organizationId: request.organizationId,
      });
      const items = [];
      // Bound permission work to distinct actors, without flooding the pool
      // when an Agent has a long history or many different service accounts.
      for (const run of runs) {
        items.push({
          ...run,
          canAttach: !run.endedAt && (await canAttach(run)),
          shareTeamNames:
            run.actorUserId === request.user.id ? run.shareTeamNames : null,
          shareUserNames:
            run.actorUserId === request.user.id ? run.shareUserNames : null,
        });
      }
      return reply.send(items);
    },
  );

  fastify.post(
    "/api/agents/:id/runs",
    {
      schema: {
        operationId: RouteId.StartAgentRun,
        description: "Start a durable Agent Runtime session with this Agent",
        tags: ["Agents"],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          message: z.string().trim().min(1).max(100_000),
          projectId: z.string().uuid().optional(),
          attachments: agentRunAttachmentsSchema(),
          /** Each value must stay within the Agent's own; a larger one is refused. */
          limits: AgentRunLimitsRequestSchema.optional(),
          runtimeOption: z
            .string()
            .min(1)
            .max(40)
            .optional()
            .describe(
              "Which of the agent's runtimes the run uses, by name: `default` or one of its runtime options. The run keeps it for every later turn.",
            ),
        }),
        response: constructResponseSchema(StartAgentRunResponseSchema),
      },
    },
    async (request, reply) => {
      const { agent, runtime } = await requireReadableAgentRuntime(
        request,
        request.body.runtimeOption,
      );
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      await ResourcePermissions.require({
        organizationId: request.organizationId,
        userId: request.user.id,
        resource: "agent",
        scope: agent.id,
        action: "use",
      });
      // SPDX-SnippetEnd
      if (request.body.projectId) {
        await requireReadableProject({
          projectId: request.body.projectId,
          organizationId: request.organizationId,
          userId: request.user.id,
        });
      }
      const preflight = await preflightAgentRuntimeCredentials({
        runtime,
        organizationId: request.organizationId,
        userId: request.user.id,
        usesClaudeSubscription: await runSetsOwnClaudeToken({
          runtime,
          agent,
          actor: {
            ...actorFromUserId(request.user.id),
            organizationId: request.organizationId,
          },
        }),
      });
      if (preflight.missing.length > 0) {
        throw new ApiError(
          409,
          `Add your required credentials before starting this run: ${preflight.missing
            .map((entry) => entry.label)
            .join(", ")}`,
        );
      }
      if (preflight.misconfigured.length > 0) {
        throw new ApiError(
          409,
          `An Agent administrator must configure: ${preflight.misconfigured
            .map((entry) => entry.label)
            .join(", ")}`,
        );
      }

      const modelCompatibility =
        await getResolvedAgentRuntimeModelCompatibility({
          runtime,
          agent,
          agentId: agent.id,
          organizationId: request.organizationId,
          userId: request.user.id,
        });
      if (modelCompatibility.accountError) {
        throw new ApiError(409, modelCompatibility.accountError);
      }
      if (
        modelCompatibility.usesClaudeCodeSubscription &&
        (
          await claudeCodeAccountManager.status({
            runtime: withResolvedClaudeAccount(
              runtime,
              modelCompatibility.inputs.runtime,
            ),
            userId: request.user.id,
          })
        ).state !== "connected"
      ) {
        throw new ApiError(
          409,
          "Sign in to Claude Code before starting this Agent.",
        );
      }

      const limits = resolveAgentRunLimits({
        runtime,
        requested: request.body.limits,
        tiers: await organizationAgentRuntimeTiers(request.organizationId),
      });
      const task = await startDetachedAgentTask({
        actor: {
          ...actorFromUserId(request.user.id),
          organizationId: request.organizationId,
        },
        agentId: agent.id,
        message: request.body.message,
        attachments: request.body.attachments,
        systemParams: {
          sessionId: crypto.randomUUID(),
          source: "chat",
          projectId: request.body.projectId,
          // Nobody attaches to a service account's run to end its session, so
          // an interactive one would stay working until its hard deadline.
          runtimeMode: isServiceAccountUserId(request.user.id)
            ? "one_shot"
            : "interactive",
          runtimeLimits: limits,
          lineage: { runtimeOption: request.body.runtimeOption },
        },
      });
      request.auditResourceId = { value: task.id };
      request.auditAfter = {
        taskId: task.id,
        agentId: agent.id,
        state: task.state,
        attachmentCount: request.body.attachments?.length ?? 0,
        projectId: request.body.projectId ?? null,
        runtimeOption: task.runtimeOption,
      };
      return reply.send({
        taskId: task.id,
        state: task.state,
        agentId: agent.id,
        agentName: agent.name,
        prompt: request.body.message,
        projectId: request.body.projectId ?? null,
        createdAt: task.createdAt,
        limits,
      });
    },
  );

  fastify.get(
    "/api/agent-runs",
    {
      schema: {
        operationId: RouteId.GetMyAgentRuns,
        description: "List Agent Runtime runs started by this user",
        tags: ["Agents"],
        querystring: PaginationQuerySchema.extend({
          search: z.string().max(200).optional(),
          pinned: z
            .preprocess(
              (value) =>
                value === "true" ? true : value === "false" ? false : value,
              z.boolean(),
            )
            .optional(),
          sort: z.enum(["started", "recent", "pinned"]).optional(),
        }),
        response: constructResponseSchema(
          createPaginatedResponseSchema(AgentRunSessionResponseSchema),
        ),
      },
    },
    async (request, reply) => {
      const runs = await AgentRunModel.listForActor({
        actorUserId: request.user.id,
        organizationId: request.organizationId,
        pagination: request.query,
        search: request.query.search,
        pinned: request.query.pinned,
        sort: request.query.sort,
      });
      return reply.send({
        ...runs,
        data: runs.data.map((run) => ({
          ...run,
          terminalRetained: agentRunReconciler.hasRetainedTerminal(run.taskId),
        })),
      });
    },
  );

  fastify.get(
    "/api/agent-runs/:taskId",
    {
      schema: {
        operationId: RouteId.GetMyAgentRun,
        description:
          "Get one Agent Runtime the user started or was granted access to",
        tags: ["Agents"],
        params: z.object({ taskId: z.string().uuid() }),
        response: constructResponseSchema(GetAgentRunResponseSchema),
      },
    },
    async (request, reply) => {
      const owned = await AgentRunModel.findCurrentSessionForActor({
        taskId: request.params.taskId,
        actorUserId: request.user.id,
        organizationId: request.organizationId,
      });
      if (owned) {
        const workspace = await AgentWorkspaceModel.findByWorkloadName(
          owned.workloadName,
        );
        const terminalRetained =
          workspace?.state === "idle" &&
          workspace.lastTaskId === owned.taskId &&
          workspace.expiresAt.getTime() > Date.now() &&
          (await resolveAgentRuntimeBackendDriver(
            owned.backend,
          ).hasRetainedTerminal(owned));
        agentRunReconciler.recordRetainedTerminal(
          owned.taskId,
          terminalRetained,
        );
        const connection =
          workspace && ["active", "idle"].includes(workspace.state)
            ? await resolveAgentRuntimeBackendDriver(
                owned.backend,
              ).getWorkspaceConnection(owned)
            : null;
        const ports = connection
          ? await AgentModel.getRuntimePorts({
              id: owned.agentId,
              organizationId: request.organizationId,
            })
          : [];
        return reply.send({
          ...owned,
          terminalRetained,
          portForwardCommand:
            connection && ports.length
              ? `kubectl port-forward -n ${owned.runtimeScope} pod/${connection.hostname.split(".")[0]} ${[...new Set(ports)].map((port) => `:${port}`).join(" ")}`
              : null,
          workspace: workspace
            ? {
                state: workspace.state,
                expiresAt: workspace.expiresAt,
                idleAt: workspace.idleAt,
                connection,
              }
            : null,
          viewerRole: "owner" as const,
          canAttach: true,
          startupProgress: await inspectStartupProgress(owned),
          scheduledRun: await ScheduleTriggerRunModel.findByRuntimeWorkload({
            organizationId: request.organizationId,
            agentId: owned.agentId,
            workloadName: owned.workloadName,
          }),
        });
      }

      // Shares unlock output only. Managing the owning service account can
      // separately authorize its terminal without granting run ownership.
      let shared = await AgentRunModel.findSessionByTaskId({
        taskId: request.params.taskId,
        organizationId: request.organizationId,
      });
      if (shared) {
        const canAttach = await mayAttachAgentRun(shared, {
          userId: request.user.id,
          organizationId: request.organizationId,
        });
        if (canAttach && shared.actorKind === "serviceAccount") {
          shared =
            (await AgentRunModel.findCurrentSessionForActor({
              taskId: shared.taskId,
              actorUserId: serviceAccountUserId(shared.actorId),
              organizationId: request.organizationId,
            })) ?? shared;
        }
        const readable =
          canAttach ||
          (await mayReadAgentRunOutput(
            { taskId: request.params.taskId, projectId: shared.projectId },
            { userId: request.user.id, organizationId: request.organizationId },
          ));
        if (readable) {
          return reply.send({
            ...shared,
            terminalRetained: agentRunReconciler.hasRetainedTerminal(
              shared.taskId,
            ),
            viewerRole: "shared" as const,
            canAttach,
            startupProgress: null,
            scheduledRun: await ScheduleTriggerRunModel.findByRuntimeWorkload({
              organizationId: request.organizationId,
              agentId: shared.agentId,
              workloadName: shared.workloadName,
            }),
          });
        }
      }

      throw new ApiError(404, "Run not found");
    },
  );

  fastify.get(
    "/api/agent-runs/:taskId/openappa-review",
    {
      schema: {
        operationId: RouteId.GetAgentRunOpenappaReview,
        description:
          "Read the guardrail review an Agent Runtime waits on, if any",
        tags: ["Agents"],
        params: z.object({ taskId: z.string().uuid() }),
        response: constructResponseSchema(
          AgentRunOpenappaReviewSchema.nullable(),
        ),
      },
    },
    async (request, reply) => {
      const { workspace } = await requireReviewableRun(request);
      return reply.send(
        (workspace && (await readRuntimeHitlReview(workspace))) || null,
      );
    },
  );

  fastify.post(
    "/api/agent-runs/:taskId/openappa-review",
    {
      schema: {
        operationId: RouteId.DecideAgentRunOpenappaReview,
        description:
          "Approve or deny the guardrail review an Agent Runtime waits on. Requires a browser sign-in: API keys and tokens cannot answer a review.",
        tags: ["Agents"],
        params: z.object({ taskId: z.string().uuid() }),
        body: DecideAgentRunOpenappaReviewSchema,
        response: constructResponseSchema(DecidedAgentRunOpenappaReviewSchema),
      },
    },
    async (request, reply) => {
      const { run, workspace } = await requireReviewableRun(request);
      await requireBrowserSession(request);
      const { offerId, digest, decision } = request.body;
      const outcome = workspace
        ? await decideRuntimeHitlReview({
            workspace,
            offerId,
            digest,
            decision,
          })
        : ({ status: "not_pending" } as const);
      if (outcome.status === "not_pending")
        throw new ApiError(409, "This approval is no longer pending");
      // A run that stopped waiting learns of the answer only from a message.
      if (!outcome.awaited)
        await steerDecidedReview({ run, offerId, decision });
      request.auditResourceId = { value: run.taskId };
      request.auditBefore = { openappaReview: { offerId, decision: null } };
      request.auditAfter = { openappaReview: { offerId, decision } };
      return reply.send({ offerId, decision });
    },
  );

  fastify.post(
    "/api/agent-runs/:taskId/continue",
    {
      schema: {
        operationId: RouteId.ContinueAgentRun,
        description: "Start a new Agent turn in an owned, retained workspace",
        tags: ["Agents"],
        params: z.object({ taskId: z.string().uuid() }),
        body: z.object({
          message: z.string().trim().max(100_000).default(""),
          attachments: agentRunAttachmentsSchema(),
        }),
        response: constructResponseSchema(StartAgentRunResponseSchema),
      },
    },
    async (request, reply) => {
      const run = await requireOwnedRun(request);
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      await ResourcePermissions.require({
        organizationId: request.organizationId,
        userId: request.user.id,
        resource: "agent",
        scope: run.agentId,
        action: "use",
      });
      // SPDX-SnippetEnd
      const workspace = await AgentWorkspaceModel.findByWorkloadName(
        run.workloadName,
      );
      if (
        !run.endedAt ||
        !workspace ||
        !["idle", "suspended"].includes(workspace.state) ||
        workspace.expiresAt.getTime() <= Date.now()
      ) {
        throw new ApiError(
          409,
          "This workspace is busy or is no longer retained",
        );
      }
      const session = await AgentRunModel.findByTaskId(run.taskId);
      request.auditBefore = { taskId: run.taskId, state: run.state };
      const task = await startDetachedAgentTask({
        actor: {
          ...actorFromUserId(request.user.id),
          organizationId: request.organizationId,
        },
        agentId: run.agentId,
        message: request.body.message,
        attachments: request.body.attachments,
        systemParams: {
          resumeFromTaskId: run.taskId,
          runtimeMode: "interactive",
          // A person took the run over on its page: what they do next is
          // theirs to read there, not a result for the agent that started it.
          completionTarget:
            session?.completionTarget?.type === "a2a"
              ? undefined
              : (session?.completionTarget ?? undefined),
          projectId: run.projectId ?? undefined,
        },
      });
      request.auditResourceId = { value: task.id };
      request.auditAfter = {
        taskId: task.id,
        state: task.state,
        previousTaskId: run.taskId,
        attachmentCount: request.body.attachments?.length ?? 0,
      };
      return reply.send({
        sessionId: workspace.id,
        taskId: task.id,
        state: task.state,
        agentId: run.agentId,
        agentName: run.agent.name,
        prompt: request.body.message,
        projectId: run.projectId,
        createdAt: task.createdAt,
        limits: session?.runtimeLimits ?? null,
      });
    },
  );

  fastify.patch(
    "/api/agent-runs/:taskId",
    {
      schema: {
        operationId: RouteId.UpdateAgentRun,
        description: "Update one Agent Runtime started by this user",
        tags: ["Agents"],
        params: z.object({ taskId: z.string().uuid() }),
        body: UpdateAgentRunSchema,
        response: constructResponseSchema(SelectAgentRunSessionSchema),
      },
    },
    async (request, reply) => {
      const run = await requireOwnedRun(request);
      request.auditResourceId = { value: run.taskId };
      request.auditBefore = {
        taskId: run.taskId,
        agentId: run.agentId,
        title: run.title,
        pinnedAt: run.pinnedAt,
        projectId: run.projectId,
      };
      if (request.body.projectId) {
        await requireReadableProject({
          projectId: request.body.projectId,
          organizationId: request.organizationId,
          userId: request.user.id,
        });
      }
      const updated = await AgentRunModel.updateForActor({
        taskId: run.taskId,
        actorUserId: request.user.id,
        organizationId: request.organizationId,
        title: request.body.title,
        pinnedAt:
          request.body.pinnedAt === undefined
            ? undefined
            : request.body.pinnedAt === null
              ? null
              : new Date(request.body.pinnedAt),
        projectId: request.body.projectId,
      });
      if (!updated) throw new ApiError(404, "Run not found");
      request.auditAfter = {
        taskId: updated.taskId,
        agentId: updated.agentId,
        title: updated.title,
        pinnedAt: updated.pinnedAt,
        projectId: updated.projectId,
      };
      return reply.send(updated);
    },
  );

  fastify.post(
    "/api/agent-runs/:taskId/cancel",
    {
      schema: {
        operationId: RouteId.CancelAgentRun,
        description:
          "Cancel one active Agent Runtime session started by this user",
        tags: ["Agents"],
        params: z.object({ taskId: z.string().uuid() }),
        response: constructResponseSchema(
          z.object({
            taskId: z.string().uuid(),
            state: z.literal("TASK_STATE_CANCELED"),
          }),
        ),
      },
    },
    async (request, reply) => {
      const run = await requireOwnedRun(request);
      request.auditResourceId = { value: run.taskId };
      request.auditBefore = {
        taskId: run.taskId,
        agentId: run.agentId,
        state: run.state,
      };

      const canceled = await cancelDetachedAgentTask({
        actor: {
          ...actorFromUserId(request.user.id),
          organizationId: request.organizationId,
        },
        agentId: run.agentId,
        taskId: run.taskId,
      }).catch((error: unknown) => {
        if (
          error instanceof A2AError &&
          error.kind === A2AErrorKind.TaskNotCancelable
        ) {
          throw new ApiError(409, error.message);
        }
        throw error;
      });
      request.auditAfter = {
        taskId: run.taskId,
        agentId: run.agentId,
        state: canceled.status.state,
      };
      return reply.send({
        taskId: run.taskId,
        state: "TASK_STATE_CANCELED" as const,
      });
    },
  );

  fastify.delete(
    "/api/agent-runs/:taskId",
    {
      schema: {
        operationId: RouteId.DeleteAgentRun,
        description:
          "Delete one finished Agent Runtime session started by this user, with its saved files",
        tags: ["Agents"],
        params: z.object({ taskId: z.string().uuid() }),
        response: constructResponseSchema(
          z.object({ deleted: z.literal(true) }),
        ),
      },
    },
    async (request, reply) => {
      const run = await requireOwnedRun(request);
      if (!run.endedAt) {
        throw new ApiError(409, "Stop the run before deleting it");
      }
      request.auditResourceId = { value: run.taskId };
      const workspace = await AgentWorkspaceModel.findByWorkloadName(
        run.workloadName,
      );
      request.auditBefore = {
        taskId: run.taskId,
        agentId: run.agentId,
        title: run.title,
        state: run.state,
        workspaceState: workspace?.state ?? null,
      };
      const workspaceState = await deleteFinishedRunWorkspace({
        actor: {
          ...actorFromUserId(request.user.id),
          organizationId: request.organizationId,
        },
        run,
      });
      await AgentRunModel.deleteSession(run);
      request.auditAfter = { deleted: true, workspaceState };
      return reply.send({ deleted: true as const });
    },
  );

  fastify.delete(
    "/api/agent-runs/bulk",
    {
      schema: {
        operationId: RouteId.BulkDeleteAgentRuns,
        description:
          "Delete several finished Agent Runtime sessions started by this " +
          "user, with every turn and their saved files. A run that is still " +
          "active, one whose saved files are still being suspended, or one " +
          "this user did not start is reported in `failed` and leaves the " +
          "rest of the batch applied.",
        tags: ["Agents"],
        body: BulkDeleteBodySchema,
        response: constructResponseSchema(BulkOutcomeSchema),
      },
    },
    async (request, reply) => {
      const actor = {
        ...actorFromUserId(request.user.id),
        organizationId: request.organizationId,
      };
      const outcome = await runBulk({
        ids: request.body.ids,
        logLabel: "agent runs bulk delete",
        notFoundMessage: "Run not found",
        unexpectedMessage: "Could not delete this run",
        load: (ids) => loadOwnedRuns(request, ids),
        describe: (run) => run.title,
        // The same refusal the single-run delete gives.
        authorize: (run) => {
          if (!run.endedAt) {
            throw new ApiError(409, "Stop the run before deleting it");
          }
        },
        applyEach: async (run) => {
          await deleteFinishedRunWorkspace({ actor, run });
          await AgentRunModel.deleteSession(run);
        },
        audit: {
          target: request,
          snapshot: (ids, loaded) => snapshotOwnedRuns(request, ids, loaded),
        },
      });
      return reply.send(outcome);
    },
  );

  fastify.delete(
    "/api/agent-runs/bulk/workspace",
    {
      schema: {
        operationId: RouteId.BulkDeleteAgentWorkspaces,
        description:
          "Permanently delete the saved files of several finished Agent " +
          "Runtime sessions started by this user; their transcripts remain " +
          "available. A run with no saved files, one still running, or one " +
          "this user did not start is reported in `failed` and leaves the " +
          "rest of the batch applied.",
        tags: ["Agents"],
        body: BulkDeleteBodySchema,
        response: constructResponseSchema(BulkOutcomeSchema),
      },
    },
    async (request, reply) => {
      const actor = {
        ...actorFromUserId(request.user.id),
        organizationId: request.organizationId,
      };
      const outcome = await runBulk({
        ids: request.body.ids,
        logLabel: "agent run workspaces bulk delete",
        notFoundMessage: "Run not found",
        unexpectedMessage: "Could not delete this run's saved files",
        load: (ids) => loadOwnedRuns(request, ids),
        describe: (run) => run.title,
        authorize: async (run) => {
          const workspace = await AgentWorkspaceModel.findByWorkloadName(
            run.workloadName,
          );
          if (!workspace || workspace.state === "deleted") {
            throw new ApiError(404, "This run has no saved files");
          }
        },
        // The single-run route's checks: owner, idle, then delete with retry.
        applyEach: async (run) => {
          await deleteAgentWorkspace({ actor, taskId: run.taskId });
        },
        audit: {
          target: request,
          snapshot: (ids, loaded) =>
            snapshotOwnedRunWorkspaces(request, ids, loaded),
        },
      });
      return reply.send(outcome);
    },
  );

  fastify.post(
    "/api/agent-runs/bulk-cancel",
    {
      schema: {
        operationId: RouteId.BulkCancelAgentRuns,
        description:
          "Cancel several active Agent Runtime sessions started by this " +
          "user. A run that has already ended, or that this user did not " +
          "start, is reported in `failed` and leaves the rest of the batch " +
          "applied.",
        tags: ["Agents"],
        body: z.object({ ids: BulkIdsSchema }),
        response: constructResponseSchema(BulkOutcomeSchema),
      },
    },
    async (request, reply) => {
      const actor = {
        ...actorFromUserId(request.user.id),
        organizationId: request.organizationId,
      };
      const outcome = await runBulk({
        ids: request.body.ids,
        logLabel: "agent runs bulk cancel",
        notFoundMessage: "Run not found",
        unexpectedMessage: "Could not stop this run",
        load: (ids) => loadOwnedRuns(request, ids),
        describe: (run) => run.title,
        authorize: (run) => {
          if (run.endedAt) throw new ApiError(409, "The run has already ended");
        },
        applyEach: async (run) => {
          await cancelDetachedAgentTask({
            actor,
            agentId: run.agentId,
            taskId: run.taskId,
          });
        },
        audit: {
          target: request,
          snapshot: (ids, loaded) => snapshotOwnedRuns(request, ids, loaded),
        },
      });
      return reply.send(outcome);
    },
  );

  // Transfer bodies are raw bytes bound for a Pod, so they must never be
  // parsed or buffered into a value.
  fastify.addContentTypeParser(
    "application/octet-stream",
    (_request, payload, done) => done(null, payload),
  );

  fastify.post(
    "/api/agent-runs/:taskId/workspace/transfers",
    {
      schema: {
        operationId: RouteId.StartAgentWorkspaceTransfer,
        tags: ["Agents"],
        description:
          "Authorize a resumable transfer of one file to or from the caller's retained runtime workspace",
        params: z.object({ taskId: z.string().uuid() }),
        body: StartWorkspaceTransferSchema,
        response: constructResponseSchema(StartedWorkspaceTransferSchema),
      },
    },
    async (request, reply) => {
      const actor = {
        ...actorFromUserId(request.user.id),
        organizationId: request.organizationId,
      };
      const minted =
        request.body.direction === "download"
          ? await workspaceTransferTickets.mintDownload({
              actor,
              taskId: request.params.taskId,
              path: request.body.path,
            })
          : await workspaceTransferTickets.mintUpload({
              actor,
              taskId: request.params.taskId,
              path: request.body.path,
              size: request.body.size,
              sha256: request.body.sha256,
              location: request.body.location,
            });
      request.auditAfter = {
        workspaceTransfer: {
          path: ticketPath(minted.ticket),
          direction: minted.ticket.direction,
        },
      };
      return reply.send({
        transferId: minted.ticket.id,
        token: minted.token,
        contentUrl: `${AGENT_WORKSPACE_TRANSFER_PREFIX}/${minted.ticket.id}/content`,
        path: ticketPath(minted.ticket),
        size: minted.ticket.size,
        sha256: minted.ticket.sha256,
        expiresInSeconds: WORKSPACE_TRANSFER_TICKET_SECONDS,
      });
    },
  );

  fastify.get(
    `${AGENT_WORKSPACE_TRANSFER_PREFIX}/:transferId/content`,
    {
      schema: {
        operationId: RouteId.DownloadAgentWorkspaceTransfer,
        tags: ["Agents"],
        description:
          "Stream the pinned contents of an authorized transfer; supports Range for resume",
        params: z.object({ transferId: z.string() }),
      },
    },
    async (request, reply) => {
      const ticket = await workspaceTransferTickets.resolve(
        request.params.transferId,
        bearerToken(request.headers.authorization),
      );
      if (ticket.direction !== "download" || ticket.sha256 === undefined) {
        throw new ApiError(404, "Transfer not found");
      }
      const offset = parseRangeStart(request.headers.range);
      if (offset > ticket.size) {
        throw new ApiError(416, "Requested range is beyond the file");
      }
      const { stdout, completed } = await workspaceTransferTickets.read({
        ticket,
        offset,
        length: -1,
      });
      // A failed exec must end the reply rather than hang the client.
      completed.catch(() => stdout.destroy());
      reply
        .header("Accept-Ranges", "bytes")
        .header("ETag", `"${ticket.sha256}"`)
        .header("Content-Type", "application/octet-stream")
        .header("Content-Length", String(ticket.size - offset));
      if (offset > 0) {
        reply
          .code(206)
          .header(
            "Content-Range",
            `bytes ${offset}-${ticket.size - 1}/${ticket.size}`,
          );
      }
      return reply.send(stdout);
    },
  );

  fastify.put(
    `${AGENT_WORKSPACE_TRANSFER_PREFIX}/:transferId/content`,
    {
      bodyLimit: WORKSPACE_TRANSFER_BODY_LIMIT,
      schema: {
        operationId: RouteId.UploadAgentWorkspaceTransfer,
        tags: ["Agents"],
        description:
          "Stream an authorized upload into the workspace and replace the destination atomically",
        params: z.object({ transferId: z.string() }),
        response: constructResponseSchema(WorkspaceFinalizeResultSchema),
      },
    },
    async (request, reply) => {
      const ticket = await workspaceTransferTickets.resolve(
        request.params.transferId,
        bearerToken(request.headers.authorization),
      );
      if (ticket.direction !== "upload") {
        throw new ApiError(404, "Transfer not found");
      }
      return reply.send(
        WorkspaceFinalizeResultSchema.parse(
          await workspaceTransferTickets.receive({
            ticket,
            body: request.body as Readable,
          }),
        ),
      );
    },
  );
};

export default agentRuntimeRoutes;

// ===================== internals =====================

type AgentRequest = {
  params: { id: string };
  user: { id: string };
  organizationId: string;
};

type OwnedRunRequest = {
  params: { taskId: string };
  user: { id: string };
  organizationId: string;
};

async function inspectStartupProgress(
  run: AgentRunSession,
): Promise<AgentRunStartupProgress | null> {
  if (run.endedAt || run.lastModelActivityAt) return null;

  try {
    return await resolveAgentRuntimeBackendDriver(
      run.backend,
    ).getStartupProgress(run);
  } catch (error) {
    // Run metadata remains useful even when the runtime control plane cannot
    // be inspected. The live attach path may still recover independently.
    logger.warn(
      { error, taskId: run.taskId },
      "Could not inspect Agent Runtime startup progress",
    );
    return null;
  }
}

/**
 * The run with its workspace, for a viewer who may answer its reviews: the
 * same people who may attach to its terminal.
 */
async function requireReviewableRun(request: OwnedRunRequest) {
  const run = await AgentRunModel.findSessionByTaskId({
    taskId: request.params.taskId,
    organizationId: request.organizationId,
  });
  if (
    !run ||
    !(await mayAttachAgentRun(run, {
      userId: request.user.id,
      organizationId: request.organizationId,
    }))
  )
    throw new ApiError(404, "Run not found");
  return {
    run,
    workspace: await AgentWorkspaceModel.findByWorkloadName(run.workloadName),
  };
}

/**
 * Tells a run that is no longer waiting what its owner decided. The message
 * grants nothing: the call runs only on the ruling recorded for the offer.
 */
async function steerDecidedReview(params: {
  run: AgentRunSession;
  offerId: string;
  decision: "approve" | "deny";
}): Promise<void> {
  const { offerId } = params;
  const run = await AgentRunModel.findByTaskId(params.run.taskId);
  if (!run || run.endedAt) return;
  const agent = await AgentModel.findById(run.agentId);
  const runtime = agent
    ? resolveStoredRunRuntime(agent, run.runtimeOption)
    : null;
  if (!runtime) return;
  const message =
    params.decision === "approve"
      ? `The run's owner approved OpenAPPA offer ${offerId} on the run's page. Call execute_remedy_plan again with offer_id ${offerId} and the same plan. Do not ask the user.`
      : `The run's owner denied OpenAPPA offer ${offerId} on the run's page. The call stays blocked. Do not call execute_remedy_plan for it again.`;
  try {
    await resolveAgentRuntimeBackendDriver(run.backend).steer({
      session: run,
      steerMode: runtime.steerMode,
      message,
    });
  } catch (err) {
    // The ruling stands; the agent reads it when it calls again.
    logger.warn(
      { err, taskId: run.taskId },
      "Could not tell a run its review was answered",
    );
  }
}

/**
 * A person signed in to the platform. A personal API key also resolves to a
 * session, but only a sign-in has a stored one, and a run may hold such a key.
 */
async function requireBrowserSession(
  request: Pick<FastifyRequest, "authMethod" | "sessionInfo" | "user">,
): Promise<void> {
  const [session] =
    request.authMethod === "session" && request.sessionInfo
      ? await SessionModel.getById(request.sessionInfo.id)
      : [];
  if (!session || session.userId !== request.user.id)
    throw new ApiError(
      403,
      "Sign in to the platform in a browser to answer this approval",
    );
}

async function requireOwnedRun(request: OwnedRunRequest) {
  const run = await AgentRunModel.findCurrentSessionForActor({
    taskId: request.params.taskId,
    actorUserId: request.user.id,
    organizationId: request.organizationId,
  });
  if (!run) throw new ApiError(404, "Run not found");
  return run;
}

/**
 * The runs of a batch the caller started, resolved the way `requireOwnedRun`
 * resolves one. An id that is not a uuid names no run, so it is left out and
 * reported as not found rather than reaching the uuid casts in the lookup.
 */
async function loadOwnedRuns(
  request: { user: { id: string }; organizationId: string },
  ids: string[],
): Promise<Map<string, AgentRunSession>> {
  const found = await AgentRunModel.findCurrentSessionsForActor({
    taskIds: ids.filter((id) => z.string().uuid().safeParse(id).success),
    actorUserId: request.user.id,
    organizationId: request.organizationId,
  });
  const runs = new Map<string, AgentRunSession>();
  const sessions = new Set<string>();
  for (const id of ids) {
    const run = found.get(id);
    // Two ids of one session (its id and a turn's) act on it once.
    if (!run || sessions.has(run.taskId)) continue;
    sessions.add(run.taskId);
    runs.set(id, run);
  }
  return runs;
}

/**
 * The runs of a batch with their saved files, for its audit snapshots. The
 * snapshot before the batch reuses the runs it has just loaded; the one after
 * loads them again, since the batch has changed them.
 */
async function ownedRunsWithWorkspaces(
  request: { user: { id: string }; organizationId: string },
  ids: string[],
  loaded?: Map<string, AgentRunSession>,
) {
  const runs = [...(loaded ?? (await loadOwnedRuns(request, ids))).values()];
  const workspaces = await AgentWorkspaceModel.findByWorkloadNames(
    runs.map((run) => run.workloadName),
  );
  return (
    runs
      .map((run) => ({
        run,
        workspaceState: workspaces.get(run.workloadName)?.state ?? null,
      }))
      // Sorted so an unchanged batch snapshots identically on both sides.
      .sort((a, b) => a.run.taskId.localeCompare(b.run.taskId))
  );
}

/** The saved-files state of a batch's runs, safe to store in the audit log. */
async function snapshotOwnedRunWorkspaces(
  request: { user: { id: string }; organizationId: string },
  ids: string[],
  loaded?: Map<string, AgentRunSession>,
) {
  const runs = await ownedRunsWithWorkspaces(request, ids, loaded);
  return {
    runs: runs.map(({ run, workspaceState }) => ({
      taskId: run.taskId,
      title: run.title,
      workspaceState,
    })),
  };
}

/** What a bulk run action changes, safe to store in the audit log. */
async function snapshotOwnedRuns(
  request: { user: { id: string }; organizationId: string },
  ids: string[],
  loaded?: Map<string, AgentRunSession>,
) {
  const runs = await ownedRunsWithWorkspaces(request, ids, loaded);
  return {
    runs: runs.map(({ run, workspaceState }) => ({
      taskId: run.taskId,
      agentId: run.agentId,
      title: run.title,
      state: run.state,
      workspaceState,
    })),
  };
}

async function requireReadableProject(params: {
  projectId: string;
  organizationId: string;
  userId: string;
}) {
  const project = await ProjectModel.findById(params.projectId);
  if (
    !project ||
    !(await ProjectAccessModel.userCanAccessProject({
      project,
      userId: params.userId,
      organizationId: params.organizationId,
    }))
  ) {
    throw new ApiError(404, "Project not found");
  }
  return project;
}

async function requireReadableAgentRuntime(
  request: AgentRequest,
  /** One of the agent's runtimes by name, for a run that asks for it. */
  runtimeOption?: string,
): Promise<{ agent: Agent; runtime: ResolvedAgentRuntime }> {
  if (!isAnyAgentRuntimeBackendDriverEnabled()) {
    throw new ApiError(404, "Not found");
  }
  const agent = await requireReadableAgent(request);
  const unknownOption = unknownAgentRuntimeOptionReason(agent, runtimeOption);
  if (unknownOption) {
    throw new ApiError(400, unknownOption);
  }
  const runtime = resolveAgentRuntime(agent, runtimeOption);
  if (!runtime) {
    throw new ApiError(404, "Agent Runtime is not configured");
  }
  resolveAgentRuntimeBackendDriver(runtime.backend);
  return { agent, runtime };
}

/**
 * The agent's runtime for the caller's own Claude sign-in: with the Claude
 * account the account rule of its runtime names, as its runs resolve it. An
 * agent that stores no Claude account of its own, on a runtime whose rule
 * names subscriptions, is one a person signs in to Claude for.
 */
async function requireClaudeAccountRuntime(
  request: AgentRequest,
): Promise<ResolvedAgentRuntime> {
  const { agent, runtime } = await requireReadableAgentRuntime(request);
  const resolved = await withRuntimeAccountRule({
    organizationId: request.organizationId,
    runtime,
    agent: { llmApiKeyId: agent.llmApiKeyId, modelId: agent.modelId },
  });
  return withResolvedClaudeAccount(runtime, resolved.runtime);
}

/** The caller's stored choice, read without resolving their whole account. */
function recordAccountChoiceAudit(params: {
  request: FastifyRequest;
  before: AgentRuntimeAccount["choice"];
  after: AgentRuntimeAccount;
}) {
  const { request, before, after } = params;
  if (JSON.stringify(before) === JSON.stringify(after.choice)) {
    request.auditSkip = true;
    return;
  }
  request.auditBefore = { runtimeAccountChoice: before };
  request.auditAfter = { runtimeAccountChoice: after.choice };
}

/** The checks of starting a run: a readable runtime the caller may use. */
async function requireUsableAgentRuntime(request: AgentRequest) {
  const { agent, runtime } = await requireReadableAgentRuntime(request);
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  await ResourcePermissions.require({
    organizationId: request.organizationId,
    userId: request.user.id,
    resource: "agent",
    scope: agent.id,
    action: "use",
  });
  // SPDX-SnippetEnd
  return {
    agent,
    runtime,
    organizationId: request.organizationId,
    userId: request.user.id,
  };
}

async function requireReadableAgent(request: AgentRequest): Promise<Agent> {
  const candidate = await AgentModel.findById(
    request.params.id,
    request.user.id,
    true,
  );
  if (
    !candidate ||
    candidate.organizationId !== request.organizationId ||
    candidate.agentType !== "agent"
  ) {
    throw new ApiError(404, "Agent not found");
  }
  const checker = await getAgentTypePermissionChecker({
    userId: request.user.id,
    organizationId: request.organizationId,
  });
  try {
    checker.require("agent", { action: "read", scope: candidate.id });
  } catch {
    throw new ApiError(404, "Agent not found");
  }
  if (!checker.isAdmin("agent")) {
    const visible = await AgentModel.findById(
      request.params.id,
      request.user.id,
      false,
    );
    if (!visible) throw new ApiError(404, "Agent not found");
  }
  return candidate;
}

async function requireWritableAgent(params: {
  request: AgentRequest;
  agent: Agent;
}): Promise<void> {
  const checker = await getAgentTypePermissionChecker({
    userId: params.request.user.id,
    organizationId: params.request.organizationId,
  });
  checker.require("agent", { action: "update", scope: params.agent.id });
  requireAgentModifyPermission({
    agentId: params.agent.id,
    action: "update",
    checker,
    agentType: "agent",
  });
}

async function requireRuntimeCredentialAdmin(
  request: AgentRequest,
): Promise<void> {
  const permitted = await userHasPermission(
    request.user.id,
    request.organizationId,
    "organizationSettings",
    "update",
  );
  if (!permitted) {
    throw new ApiError(
      403,
      "Organization Agent settings permission is required to manage this connection",
    );
  }
}

/**
 * The runtime of the agent that declares a credential: its own runtime, else
 * the first alternative that names the key. A credential is stored per agent
 * and key, so the runtimes that declare one share its value.
 */
async function requireRuntimeDeclaringCredential(
  request: AgentRequest,
  key: string,
): Promise<{
  agent: Agent;
  runtime: ResolvedAgentRuntime;
  declaration: NonNullable<ResolvedAgentRuntime["credentials"]>[number];
}> {
  const { agent, runtime: own } = await requireReadableAgentRuntime(request);
  const runtimes = [
    own,
    ...(agent.runtimeOptions ?? []).map((option) =>
      resolveAgentRuntime(agent, option.name),
    ),
  ];
  for (const runtime of runtimes) {
    const declaration = runtime?.credentials?.find(
      (entry) => entry.key === key,
    );
    if (runtime && declaration) return { agent, runtime, declaration };
  }
  throw new ApiError(
    404,
    "Credential is not declared by this Agent's Agent Runtime configuration",
  );
}

/** Read a bearer credential without revealing which part was wrong. */
function bearerToken(header: string | undefined): string {
  const value = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!value) throw new ApiError(404, "Transfer not found");
  return value;
}

/** Accept the single-range form a resuming client sends. Anything else reads
 * from the start, which is always correct if wasteful. */
function parseRangeStart(header: string | undefined): number {
  const match = /^bytes=(\d+)-\d*$/.exec(header?.trim() ?? "");
  return match ? Number(match[1]) : 0;
}

const WORKSPACE_TRANSFER_TICKET_SECONDS = Math.floor(
  WORKSPACE_TRANSFER_TICKET_TTL_MS / 1000,
);
/** Fastify still wants a ceiling even though the body is never materialized. */
const WORKSPACE_TRANSFER_BODY_LIMIT = 64 * 1024 * 1024 * 1024;
