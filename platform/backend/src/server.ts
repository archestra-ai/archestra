const isMainModule =
  process.argv[1]?.includes("server.mjs") ||
  process.argv[1]?.includes("server.ts") ||
  process.argv[1]?.endsWith("/server");

/**
 * Import sentry for error-tracking
 *
 * THEN import tracing to ensure auto-instrumentation works properly (must import sentry before tracing as
 * some of Sentry's auto-instrumentations rely on the sentry client being initialized)
 *
 * Only do this if the server is being run directly (not imported)
 */
if (isMainModule) {
  await import("./observability/sentry");
  await import("./observability/tracing/sdk");
}

// Binds the ports of the layers below before any other module loads.
import "@/server/composition";
import { isWorker } from "node:cluster";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  EmbeddingDimensionsSchema,
  LocalConfigEnvironmentDefaultSchema,
  SUPPORTED_EMBEDDING_DIMENSIONS,
} from "@archestra/shared";
import fastifyCors, { type FastifyCorsOptions } from "@fastify/cors";
import fastifyFormbody from "@fastify/formbody";
import fastifySwagger from "@fastify/swagger";
import * as Sentry from "@sentry/node";
import type { FastifyRequest } from "fastify";
import {
  createJsonSchemaTransformObject,
  jsonSchemaTransform,
} from "fastify-type-provider-zod";
import { z } from "zod";
import { a2aTaskRunService } from "@/agents/a2a/a2a-task-run-service";
import { chatOpsManager } from "@/agents/chatops/chatops-manager";
import {
  cleanupEmailProvider,
  cleanupOldProcessedEmails,
  EMAIL_SUBSCRIPTION_RENEWAL_INTERVAL,
  initializeEmailProvider,
  PROCESSED_EMAIL_CLEANUP_INTERVAL_MS,
  renewEmailSubscriptionIfNeeded,
} from "@/agents/incoming-email";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { revokeBasicAuthOnlySessions } from "@/auth/basic-auth-lockout";
import { authPlugin as fastifyAuthPlugin } from "@/auth/fastify-plugin";
import { cacheManager } from "@/cache-manager";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import mcpClient, {
  registerMcpClientHibernationInvalidation,
} from "@/clients/mcp-client";
// SPDX-SnippetEnd
import config, {
  resolveAllowedOrigins,
  shouldRunWebServer,
  shouldRunWorker,
  validateShutdownPodGrace,
} from "@/config";
import { verifyEncryptedChatConfig } from "@/content-encryption/encrypted-chat-escrow";
// oxlint-disable-next-line no-restricted-imports -- dual-licensed, self-guards on the license flag
import { verifyContentEncryptionKey } from "@/content-encryption/guard.ee";
// oxlint-disable-next-line no-restricted-imports -- dual-licensed, self-guards on the license flag
import { assertRetentionConfigLicensed } from "@/data-retention/license-gate.ee";
import {
  getPoolStats,
  initializeDatabase,
  isDatabaseHealthy,
} from "@/database";
import { warnIfConnectionDemandExceedsServer } from "@/database/connection-capacity-check";
import {
  createAgentToolsIndexes,
  createInteractionsIndexes,
  createMcpServerIndexes,
  createMcpToolCallsIndexes,
  dropContentTrgmIndexesUnderEncryption,
  dropLegacyPayloadTrgmIndexes,
} from "@/database/index-maintenance";
import { enterpriseTier } from "@/enterprise-tier";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// oxlint-disable-next-line no-restricted-imports -- runtime-gated image prefetch
import { agentImagePrefetcher } from "@/k8s/agent-runtime/image-prefetch.ee";
// SPDX-SnippetEnd
import { agentRuntimeClassDetector } from "@/k8s/agent-runtime/runtime-class";
import { agentSandboxApi } from "@/k8s/agent-runtime/sandbox-api";
import { agentWarmPoolManager } from "@/k8s/agent-runtime/warm-pool";
import { codeSandboxManager } from "@/k8s/code-sandbox/manager";
import { McpServerRuntimeManager } from "@/k8s/mcp-server-runtime";
import { retiredNamespaceDrainer } from "@/k8s/retired-namespaces";
import logger from "@/logging";
import { enterpriseLicenseMiddleware } from "@/middleware";
import { initAuditDecisions } from "@/middleware/audit-decisions";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import { initAuditRegistry } from "@/middleware/audit-log-registry";
import { PlaywrightRuntimeModel } from "@/models";
import InteractionSessionHeadModel from "@/models/interaction-session-head";
import OrganizationModel from "@/models/organization";
import { ngrokTunnelManager } from "@/ngrok-tunnel-manager";
import { initializeObservabilityMetrics } from "@/observability";
import { tagErrorReportsWithDeployment } from "@/observability/error-report-context";
import { memoryFlightRecorder } from "@/observability/memory-flight-recorder";
import { activeUsersMetricCollector } from "@/observability/metrics/active-users";
import { reportAbnormalPreviousTermination } from "@/observability/previous-termination-report";
import { productAnalytics } from "@/observability/product-analytics";
import { registerRequestTracking } from "@/observability/request-tracker";
// oxlint-disable-next-line no-restricted-imports -- dual-licensed, self-guards on the license flag
import { rumExporter } from "@/observability/rum/exporter.ee";
import { createCachedOpenApiRouteHandler } from "@/openapi/cached-openapi-route";
import { enrichOpenApiWithRbac } from "@/openapi/enrich-openapi-with-rbac";
import { openappaBatteriesService } from "@/openappa/batteries";
import {
  declareOpenappaInstalls,
  openappaReadiness,
  recompileAllOnStart,
  startOpenappaRuntime,
} from "@/openappa/service";
import { initializeLlmProxyPlugins } from "@/proxy/plugins/registry";
import guardrailsNoopAnnotatorRoutes from "@/routes/guardrails-policy/guardrails-noop-annotator.routes";
import { registerLlmBatchTaskHandlers } from "@/routes/proxy/batch/batch-tasks";
import { captureClientRuntimeEvidence } from "@/routes/proxy/utils/client-runtime-evidence";
import { activeChatRunService } from "@/services/active-chat-run";
import { ensureAgentRuntimeLockUpgrade } from "@/services/agent-runtime/agent-runtime-lock-upgrade";
import { agentRunReconciler } from "@/services/agent-runtime/reconciler";
import {
  APP_BASE_CSS_PATH,
  APP_SDK_PATH,
} from "@/services/apps/app-sdk-injection";
import { latestReleaseFollower } from "@/services/archestra-cli/latest-release";
import { instanceAnalyticsService } from "@/services/instance-analytics";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// oxlint-disable-next-line no-restricted-imports -- runtime-gated EE model import
import { mcpActiveUseTracker } from "@/services/mcp-active-use.ee";
// SPDX-SnippetEnd
import { mcpGatewayTaskReaper } from "@/services/mcp-gateway-task-reaper";
import { mcpImageUpdateChecker } from "@/services/mcp-image-update-checker";
import {
  startSharedEnvironmentReplicaSweep,
  stopSharedEnvironmentReplicaSweep,
} from "@/services/mcp-shared-environment-replicas";
import { reconcileCatalogToolPrefixes } from "@/services/mcp-tool-names";
import { mcpToolsRefreshManager } from "@/services/mcp-tools-refresh";
import { initializeManagedPlaywrightRuntime } from "@/services/playwright-runtime";
import { ensureScopedResourcePermissionCutover } from "@/services/resource-permissions-cutover";
import { seedRequiredStartingData } from "@/services/seed";
import { bootstrapServiceAccounts } from "@/services/service-account-bootstrap";
import { sreAgentService } from "@/services/sre-agent";
import { systemKeyManager } from "@/services/system-key-manager";
import { skillSandboxRuntimeService } from "@/skills-sandbox/skill-sandbox-runtime-service";
import { createStartupHealthServer } from "@/startup-health";
import { taskQueueService } from "@/task-queue";
import { registerTaskHandlers } from "@/task-queue/handlers";
import {
  Anthropic,
  Archestra,
  Cerebras,
  Cohere,
  DeepSeek,
  Gemini,
  Groq,
  InteractionVirtualKeySchema,
  Jev,
  Minimax,
  Mistral,
  Ollama,
  OllamaNative,
  OpenAi,
  Openrouter,
  Perplexity,
  Vllm,
  Xai,
  Zhipuai,
} from "@/types";
import websocketService from "@/websocket";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "./fastify-instance";
import {
  initializeProcessMetrics,
  registerMetricsPlugin,
  registerStandaloneMetricsEndpoint,
} from "./metrics-registration";
import * as routes from "./routes";
import {
  msTeamsGeneratedImageRoutes,
  msTeamsWebhookRoutes,
} from "./routes/chatops";
import { publicConfigRoutes } from "./routes/config";
import { incomingEmailWebhookRoutes } from "./routes/incoming-email";
import { createOAuthAwareCorsDelegate } from "./routes/oauth-cors";
import { HEALTH_PATH } from "./routes/route-paths";
import { registerApiCompression } from "./server/api-compression";
import { deprecatedPortListeners } from "./server/deprecated-port";
import {
  beginLlmProxyDrain,
  drainLlmProxyRequests,
} from "./server/llm-proxy-drain";
import { registerRequestLogging } from "./server/request-logging";
import { registerSpa } from "./server/spa";
import {
  drainBackgroundWork,
  trackBackgroundWork,
} from "./utils/background-work";

async function flushShutdownTelemetry(): Promise<void> {
  if (!isMainModule) return;
  // Send product events still waiting for their batch.
  await productAnalytics.flush();
  // Deliver queued error reports before exit; resolves at once without Sentry.
  await Sentry.flush(SENTRY_SHUTDOWN_FLUSH_TIMEOUT_MS);
  await (await import("./observability/tracing/sdk")).shutdownTelemetry();
}

const SENTRY_SHUTDOWN_FLUSH_TIMEOUT_MS = 3_000;

function shutdownTimeoutMs(): number {
  return (
    (Math.max(
      config.shutdown.drainSeconds,
      config.kb.taskWorkerShutdownTimeoutSeconds,
    ) +
      config.shutdown.cleanupSeconds) *
    1000
  );
}

import {
  UserConfigFieldDefaultSchema,
  UserConfigFieldSchema,
} from "./types/mcp-catalog";

export type { FastifyInstanceWithZod } from "./fastify-instance";
export { createFastifyInstance } from "./fastify-instance";
export {
  addMetricsAuthenticationHook,
  registerMetricsPlugin,
  registerStandaloneMetricsEndpoint,
} from "./metrics-registration";

/** Max time to wait for cleanup operations during graceful shutdown before exiting */
const SHUTDOWN_CLEANUP_TIMEOUT_MS = 3000;
const ACTIVE_CHAT_RUN_REAPER_INTERVAL_MS = 60 * 1000;

import { assertPortsBound } from "@/models/ports";
// Enterprise routes are always loaded. Access is gated at request time by the
// EnterpriseTierService, which auto-enables enterprise features for teams below
// the small-team threshold even when no enterprise license env var is set.
// oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
import * as eeRoutes from "./routes/index.ee";

// The composition module, imported first, bound the ports of the layers
// below; stop here if one is unbound.
assertPortsBound();

const {
  api: {
    port,
    name,
    version,
    host,
    corsOrigins,
    apiKeyAuthorizationHeaderName,
  },
  test: { enableE2eTestEndpoints, testValue },
  observability,
} = config;

/**
 * Register schemas in global zod registry for OpenAPI generation.
 * This enables proper $ref generation in the OpenAPI spec.
 */
export function registerOpenApiSchemas() {
  z.globalRegistry.add(OpenAi.API.ChatCompletionRequestSchema, {
    id: "OpenAiChatCompletionRequest",
  });
  z.globalRegistry.add(OpenAi.API.ChatCompletionResponseSchema, {
    id: "OpenAiChatCompletionResponse",
  });
  z.globalRegistry.add(Gemini.API.GenerateContentRequestSchema, {
    id: "GeminiGenerateContentRequest",
  });
  z.globalRegistry.add(Gemini.API.GenerateContentResponseSchema, {
    id: "GeminiGenerateContentResponse",
  });
  z.globalRegistry.add(Anthropic.API.MessagesRequestSchema, {
    id: "AnthropicMessagesRequest",
  });
  z.globalRegistry.add(Anthropic.API.MessagesResponseWireSchema, {
    id: "AnthropicMessagesResponse",
  });
  z.globalRegistry.add(Cerebras.API.ChatCompletionRequestSchema, {
    id: "CerebrasChatCompletionRequest",
  });
  z.globalRegistry.add(Cerebras.API.ChatCompletionResponseSchema, {
    id: "CerebrasChatCompletionResponse",
  });
  z.globalRegistry.add(Cohere.API.ChatRequestSchema, {
    id: "CohereChatRequest",
  });
  z.globalRegistry.add(Cohere.API.ChatResponseSchema, {
    id: "CohereChatResponse",
  });
  z.globalRegistry.add(Mistral.API.ChatCompletionRequestSchema, {
    id: "MistralChatCompletionRequest",
  });
  z.globalRegistry.add(Mistral.API.ChatCompletionResponseSchema, {
    id: "MistralChatCompletionResponse",
  });
  z.globalRegistry.add(Perplexity.API.ChatCompletionRequestSchema, {
    id: "PerplexityChatCompletionRequest",
  });
  z.globalRegistry.add(Perplexity.API.ChatCompletionResponseSchema, {
    id: "PerplexityChatCompletionResponse",
  });
  z.globalRegistry.add(Groq.API.ChatCompletionRequestSchema, {
    id: "GroqChatCompletionRequest",
  });
  z.globalRegistry.add(Groq.API.ChatCompletionResponseSchema, {
    id: "GroqChatCompletionResponse",
  });
  z.globalRegistry.add(Openrouter.API.ChatCompletionRequestSchema, {
    id: "OpenrouterChatCompletionRequest",
  });
  z.globalRegistry.add(Openrouter.API.ChatCompletionResponseSchema, {
    id: "OpenrouterChatCompletionResponse",
  });
  z.globalRegistry.add(Jev.API.DecisionsRequestSchema, {
    id: "JevDecisionsRequest",
  });
  z.globalRegistry.add(Jev.API.DecisionsResponseSchema, {
    id: "JevDecisionsResponse",
  });
  z.globalRegistry.add(Vllm.API.ChatCompletionRequestSchema, {
    id: "VllmChatCompletionRequest",
  });
  z.globalRegistry.add(Vllm.API.ChatCompletionResponseSchema, {
    id: "VllmChatCompletionResponse",
  });
  z.globalRegistry.add(Ollama.API.ChatCompletionRequestSchema, {
    id: "OllamaChatCompletionRequest",
  });
  z.globalRegistry.add(Ollama.API.ChatCompletionResponseSchema, {
    id: "OllamaChatCompletionResponse",
  });
  z.globalRegistry.add(OllamaNative.API.ChatRequestSchema, {
    id: "OllamaNativeChatRequest",
  });
  z.globalRegistry.add(OllamaNative.API.ChatResponseSchema, {
    id: "OllamaNativeChatResponse",
  });
  z.globalRegistry.add(Zhipuai.API.ChatCompletionRequestSchema, {
    id: "ZhipuaiChatCompletionRequest",
  });
  z.globalRegistry.add(Zhipuai.API.ChatCompletionResponseSchema, {
    id: "ZhipuaiChatCompletionResponse",
  });
  z.globalRegistry.add(DeepSeek.API.ChatCompletionRequestSchema, {
    id: "DeepSeekChatCompletionRequest",
  });
  z.globalRegistry.add(DeepSeek.API.ChatCompletionResponseSchema, {
    id: "DeepSeekChatCompletionResponse",
  });
  z.globalRegistry.add(Archestra.API.ChatCompletionRequestSchema, {
    // white-label-ok: wire identifier, not copy
    id: "ArchestraChatCompletionRequest",
  });
  z.globalRegistry.add(Archestra.API.ChatCompletionResponseSchema, {
    // white-label-ok: wire identifier, not copy
    id: "ArchestraChatCompletionResponse",
  });
  z.globalRegistry.add(Minimax.API.ChatCompletionRequestSchema, {
    id: "MinimaxChatCompletionRequest",
  });
  z.globalRegistry.add(Minimax.API.ChatCompletionResponseSchema, {
    id: "MinimaxChatCompletionResponse",
  });
  z.globalRegistry.add(Xai.API.ChatCompletionRequestSchema, {
    id: "XaiChatCompletionRequest",
  });
  z.globalRegistry.add(Xai.API.ChatCompletionResponseSchema, {
    id: "XaiChatCompletionResponse",
  });
  z.globalRegistry.add(UserConfigFieldDefaultSchema, {
    id: "UserConfigFieldDefault",
  });
  z.globalRegistry.add(LocalConfigEnvironmentDefaultSchema, {
    id: "LocalConfigEnvironmentDefault",
  });
  z.globalRegistry.add(UserConfigFieldSchema, {
    id: "UserConfigField",
  });
  z.globalRegistry.add(EmbeddingDimensionsSchema, {
    id: "EmbeddingDimensions",
    enum: [...SUPPORTED_EMBEDDING_DIMENSIONS],
  });
  // Referenced from every interaction response variant (one per provider) and
  // from the session summary. Registered so the spec emits a single component
  // instead of inlining the same object at ~60 sites.
  z.globalRegistry.add(InteractionVirtualKeySchema, {
    id: "InteractionVirtualKey",
  });
}

// Register schemas at module load time
registerOpenApiSchemas();

/**
 * Register the OpenAPI/Swagger plugin on a Fastify instance.
 * @param fastify - The Fastify instance to register the plugin on
 * @param options - Optional overrides for the OpenAPI spec (e.g., servers)
 */
export async function registerSwaggerPlugin(fastify: FastifyInstanceWithZod) {
  await fastify.register(fastifySwagger, {
    openapi: {
      openapi: "3.0.0",
      info: {
        title: name,
        version,
      },
    },
    hideUntagged: true,
    transform: jsonSchemaTransform,
    transformObject: createJsonSchemaTransformObject({
      zodToJsonConfig: { target: "openapi-3.0" },
    }),
  });
}

/**
 * Register all API routes on a Fastify instance.
 * @param fastify - The Fastify instance to register routes on
 */
export async function registerApiRoutes(fastify: FastifyInstanceWithZod) {
  fastify.addHook("onRequest", async (request) => {
    captureClientRuntimeEvidence(request);
  });
  await initializeLlmProxyPlugins();
  for (const route of Object.values(routes)) {
    fastify.register(route);
  }
  for (const route of Object.values(eeRoutes)) {
    fastify.register(route);
  }
}

/**
 * Register only the routes needed by the worker for A2A / scheduled task execution:
 * the LLM proxy, the MCP gateway, and the APPA runtime's loopback endpoints.
 * These routes are called via localhost by executeA2AMessage and are not exposed
 * externally — the K8s Service only targets platform pods, not worker pods.
 */
export async function registerWorkerRoutes(fastify: FastifyInstanceWithZod) {
  await initializeLlmProxyPlugins();
  // LLM Proxy routes (all providers)
  fastify.register(routes.anthropicProxyRoutes);
  fastify.register(routes.archestraProxyRoutes);
  fastify.register(routes.openAiProxyRoutes);
  fastify.register(routes.geminiProxyRoutes);
  fastify.register(routes.azureProxyRoutes);
  fastify.register(routes.bedrockProxyRoutes);
  fastify.register(routes.bedrockOpenaiProxyRoutes);
  fastify.register(routes.cerebrasProxyRoutes);
  fastify.register(routes.cohereProxyRoutes);
  fastify.register(routes.deepseekProxyRoutes);
  fastify.register(routes.githubCopilotProxyRoutes);
  fastify.register(routes.groqProxyRoutes);
  fastify.register(routes.jevProxyRoutes);
  fastify.register(routes.kimiProxyRoutes);
  fastify.register(routes.kimiCodeProxyRoutes);
  fastify.register(routes.microsoft365CopilotProxyRoutes);
  fastify.register(routes.minimaxProxyRoutes);
  fastify.register(routes.modelRouterProxyRoutes);
  fastify.register(routes.mistralProxyRoutes);
  fastify.register(routes.ollamaProxyRoutes);
  fastify.register(routes.ollamaNativeProxyRoutes);
  fastify.register(routes.openrouterProxyRoutes);
  fastify.register(routes.perplexityProxyRoutes);
  fastify.register(routes.vllmProxyRoutes);
  fastify.register(routes.xaiProxyRoutes);
  fastify.register(routes.zhipuaiProxyRoutes);
  // MCP Gateway (tool listing + tool calls via JSON-RPC)
  fastify.register(routes.mcpGatewayRoutes);
  // Loopback endpoints the in-process APPA runtime posts to
  fastify.register(guardrailsNoopAnnotatorRoutes);
  fastify.register(routes.openappaArchestraAnnotatorRoutes);
  fastify.register(routes.openappaHelpersRoutes);
}

/**
 * Create separate Fastify instance for metrics on a separate port
 *
 * This is to avoid exposing the metrics endpoint, by default, the metrics endpoint
 */
let metricsServerInstance: Awaited<
  ReturnType<typeof createFastifyInstance>
> | null = null;

const startMetricsServer = async () => {
  const metricsServer = createFastifyInstance();
  metricsServerInstance = metricsServer;

  metricsServer.get(HEALTH_PATH, () => ({ status: "ok" }));

  await registerStandaloneMetricsEndpoint({
    fastify: metricsServer,
    // The web process already registers default metrics on its main Fastify
    // instance. The dedicated metrics server must only expose that registry.
    enableDefaultMetrics: false,
  });

  // Start metrics server on dedicated port
  await metricsServer.listen({
    port: observability.metrics.port,
    host,
  });
  metricsServer.log.info(
    `Metrics server started on port ${observability.metrics.port}${
      observability.metrics.secret
        ? " (with authentication)"
        : " (no authentication)"
    }`,
  );
};

// ============ Public-endpoints listener ============

/**
 * Optional dedicated Fastify listener (ARCHESTRA_PUBLIC_ENDPOINTS_PORT) that
 * aliases the publicly-exposable endpoints on their own port: the MS Teams
 * incoming webhook, the signed image links in its messages, the incoming email
 * webhook, and the webhook trigger endpoint.
 *
 * It registers the exact same route handlers as the main server, and the main
 * API port keeps serving the endpoints in every configuration. The dedicated
 * port exists so a firewall can expose only the endpoints that must be
 * publicly reachable without exposing the whole API.
 *
 * As on the main port, each authenticates in-route (Bot Framework JWT
 * validation, an image link's signed token, the email subscription's client
 * state, a webhook trigger's signature), so the auth plugin is not registered here.
 */
let publicEndpointsServerInstance: FastifyInstanceWithZod | null = null;

const startPublicEndpointsServer = async () => {
  const { publicEndpointsPort } = config.api;
  if (!publicEndpointsPort) {
    return;
  }

  const server = createFastifyInstance();
  publicEndpointsServerInstance = server;

  server.get(HEALTH_PATH, () => ({ status: "ok" }));

  await server.register(msTeamsWebhookRoutes);
  await server.register(msTeamsGeneratedImageRoutes);
  await server.register(incomingEmailWebhookRoutes);
  await server.register(eeRoutes.webhookTriggerIngressRoutes);

  await server.listen({ port: publicEndpointsPort, host });
  server.log.info(
    `Public-endpoints listener started on port ${publicEndpointsPort} (aliasing the main API port's MS Teams webhook, MS Teams image, incoming email and webhook trigger endpoints)`,
  );
};

// ============ MCP Sandbox Server ============

/**
 * Read and prepare the sandbox proxy HTML at startup.
 * Returns null if the file is not found (non-fatal — sandbox route won't be registered).
 */
const loadSandboxHtml = (): string | null => {
  const { filePath } = config.mcpSandbox;
  try {
    const rawHtml = readFileSync(filePath, "utf-8");
    // Inject allowed origins at startup (comes from env config, doesn't change at runtime).
    // The placeholder is replaced with a JSON array; empty array = allow any origin (dev/open mode).
    // Escape < and > to prevent </script> breakout when embedded in HTML.
    const safeJson = JSON.stringify(config.mcpSandbox.allowedOrigins)
      .replace(/</g, "\\u003c")
      .replace(/>/g, "\\u003e");
    return rawHtml.replace("__ARCHESTRA_ALLOWED_ORIGINS__", safeJson);
  } catch (err) {
    logger.warn(
      { err, filePath },
      "MCP sandbox proxy HTML not found — /_sandbox/ route will not be registered",
    );
    return null;
  }
};

const sandboxHtml = loadSandboxHtml();

/**
 * Load the ext-apps guest SDK bundle (the `App` client + its deps) so it can be
 * served same-deployment under /_sandbox/. The Archestra Apps SDK imports it to
 * connect to the host — apps never touch it directly. Resolved from
 * node_modules at startup so it tracks the installed ext-apps version. Returns
 * null (non-fatal) if it can't be read.
 */
const loadExtAppsSdk = (): string | null => {
  try {
    const sdkPath = createRequire(import.meta.url).resolve(
      "@modelcontextprotocol/ext-apps/app-with-deps",
    );
    return readFileSync(sdkPath, "utf-8");
  } catch (err) {
    logger.warn(
      { err },
      "ext-apps guest SDK bundle not found — /_sandbox/ext-apps-app.js will not be registered",
    );
    return null;
  }
};

const extAppsSdk = loadExtAppsSdk();

/**
 * Load the Archestra Apps SDK (the `window.archestra` microframework injected
 * into owned apps — see services/apps/app-sdk-injection.ts) so it can be
 * served same-deployment under /_sandbox/. Returns null (non-fatal) if it
 * can't be read.
 */
const loadArchestraAppSdk = (): string | null => {
  // co-located with the sandbox proxy HTML in the backend static dir
  const staticDir = path.dirname(config.mcpSandbox.filePath);
  const sdkPath = path.join(staticDir, "archestra-app-sdk.js");
  try {
    return readFileSync(sdkPath, "utf-8");
  } catch (err) {
    logger.warn(
      { err, sdkPath },
      "Archestra Apps SDK not found — /_sandbox/archestra-app-sdk.js will not be registered",
    );
    return null;
  }
};

const archestraAppSdk = loadArchestraAppSdk();

/**
 * Load the platform baseline stylesheet injected into every owned app at serve
 * time (see services/apps/app-sdk-injection.ts) so it can be served
 * same-deployment under /_sandbox/. Returns null (non-fatal) if unreadable.
 */
const loadArchestraAppBaseCss = (): string | null => {
  const cssPath = path.join(
    path.dirname(config.mcpSandbox.filePath),
    "archestra-app-base.css",
  );
  try {
    return readFileSync(cssPath, "utf-8");
  } catch (err) {
    logger.warn(
      { err, cssPath },
      "Archestra app base stylesheet not found — /_sandbox/archestra-app-base.css will not be registered",
    );
    return null;
  }
};

const archestraAppBaseCss = loadArchestraAppBaseCss();

/**
 * Build the `frame-ancestors` source list for the sandbox proxy response.
 *
 * Only origins the operator actually declared may restrict this policy —
 * `ARCHESTRA_FRONTEND_URL` and friends (via `mcpSandbox.allowedOrigins`) and a
 * configured `ARCHESTRA_MCP_SANDBOX_DOMAIN`. A deployment that declares none of
 * them is an open one: the sandbox must stay embeddable wherever the platform is
 * reached, so the policy stays `*`.
 *
 * @public — exercised by server.test.ts (knip --production ignores tests)
 */
export function buildSandboxFrameAncestors(params: {
  allowedOrigins: readonly string[];
  sandboxDomain: string | null | undefined;
}): string {
  const declared = [...params.allowedOrigins];
  if (params.sandboxDomain) {
    declared.push(`*.${params.sandboxDomain}`);
  }
  if (declared.length === 0) return "*";

  return [...new Set(declared)].join(" ");
}

/**
 * Register the sandbox proxy route on the main Fastify instance.
 *
 * Serves the sandbox proxy HTML under /_sandbox/ with frame-ancestors header.
 * CSP for guest content is handled entirely by the proxy HTML (meta tag injection).
 * Isolation comes from cross-origin (localhost swap or domain) or opaque origin fallback.
 */
const registerSandboxRoute = (
  fastify: ReturnType<typeof createFastifyInstance>,
) => {
  if (!sandboxHtml) return;

  if (process.env.ARCHESTRA_MCP_SANDBOX_PORT) {
    logger.warn(
      "ARCHESTRA_MCP_SANDBOX_PORT is deprecated and no longer used. " +
        "The sandbox is now served from the main backend on /_sandbox/. " +
        "Remove this env var from your configuration.",
    );
  }

  // frame-ancestors restricts which origins can embed this sandbox iframe.
  // This is the only CSP directive set via HTTP header — it cannot be set via meta tag.
  // Guest content CSP is handled by the proxy HTML (meta tag injection from
  // sandbox-resource-ready message). Purely config-derived, so resolve it once.
  const frameAncestors = buildSandboxFrameAncestors({
    allowedOrigins: config.mcpSandbox.allowedOrigins,
    sandboxDomain: config.mcpSandbox.domain,
  });
  if (frameAncestors !== "*") {
    // Reaching the platform on any other origin makes the browser refuse the
    // sandbox iframe outright, and an app then renders as an empty box with no
    // JS-visible error. Say so at startup so that is a one-line diagnosis.
    logger.info(
      { frameAncestors },
      "MCP App sandbox may only be embedded by these origins (from ARCHESTRA_FRONTEND_URL / ARCHESTRA_AUTH_ADDITIONAL_TRUSTED_ORIGINS / ARCHESTRA_MCP_SANDBOX_DOMAIN)",
    );
  }

  fastify.get("/_sandbox/mcp-sandbox-proxy.html", async (request, reply) => {
    // When a sandbox domain is configured, validate the Host header matches
    // *.{domain} to prevent the sandbox route from being abused on the main origin.
    if (config.mcpSandbox.domain) {
      const host = request.hostname;
      if (!host.endsWith(`.${config.mcpSandbox.domain}`)) {
        return reply.status(403).send("Invalid sandbox host");
      }
    }

    void reply.header(
      "Content-Security-Policy",
      `frame-ancestors ${frameAncestors}`,
    );

    // Prevent caching to ensure fresh CSP on each load
    void reply.header("Cache-Control", "no-cache, no-store, must-revalidate");
    void reply.header("Pragma", "no-cache");
    void reply.header("Expires", "0");

    void reply.type("text/html");
    return reply.send(sandboxHtml);
  });

  // The ext-apps guest SDK, served same-deployment so app templates can import
  // it (see loadExtAppsSdk). Module imports from an opaque-origin guest are
  // cross-origin, so allow any origin — the bundle is a public, immutable asset.
  if (extAppsSdk) {
    fastify.get("/_sandbox/ext-apps-app.js", async (_request, reply) => {
      void reply.header("Access-Control-Allow-Origin", "*");
      // The URL is not content-hashed and the bundle tracks the installed
      // ext-apps version, so cache briefly (not immutable) — an upgrade must
      // reach clients without waiting out a year-long cache.
      void reply.header("Cache-Control", "public, max-age=3600");
      void reply.type("text/javascript");
      return reply.send(extAppsSdk);
    });
  }

  // The Archestra Apps SDK (window.archestra), loaded by the <script src>
  // injected into every owned app at serve time. Cached only briefly: the
  // session-recording half of this file evolves with the player it talks to,
  // and a browser replaying yesterday's cached SDK against today's player
  // drops replay messages on the floor in ways that read as a broken
  // recording. Sixty seconds bounds that skew to the minute after a deploy
  // while sparing every ordinary app load a re-fetch. Deliberately no
  // stale-while-revalidate — it would serve the hour-stale copy exactly
  // once, on the load where the skew bites.
  if (archestraAppSdk) {
    fastify.get(APP_SDK_PATH, async (_request, reply) => {
      void reply.header("Access-Control-Allow-Origin", "*");
      void reply.header("Cache-Control", "public, max-age=60");
      void reply.type("text/javascript");
      return reply.send(archestraAppSdk);
    });
  }

  // The platform baseline stylesheet, loaded by the <link> injected into every
  // owned app at serve time. Same delivery posture as the SDK above.
  if (archestraAppBaseCss) {
    fastify.get(APP_BASE_CSS_PATH, async (_request, reply) => {
      void reply.header("Access-Control-Allow-Origin", "*");
      void reply.header("Cache-Control", "public, max-age=3600");
      void reply.type("text/css");
      return reply.send(archestraAppBaseCss);
    });
  }
};

const startMcpServerRuntime = async (
  fastify: ReturnType<typeof createFastifyInstance>,
) => {
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // Demand can be served while K8s initialization is still running or after it
  // fails. Start protection first so long calls keep heartbeating either way.
  mcpActiveUseTracker.start();
  // SPDX-SnippetEnd
  // Initialize MCP Server Runtime (K8s-based)
  if (McpServerRuntimeManager.isEnabled) {
    try {
      // Set up callbacks for runtime initialization
      McpServerRuntimeManager.onRuntimeStartupSuccess = () => {
        fastify.log.info("MCP Server Runtime initialized successfully");
        // Copies of shared self-hosted servers in their shared environments:
        // created or removed now for shares changed while this was down, and
        // swept periodically after.
        startSharedEnvironmentReplicaSweep();
        void initializeManagedPlaywrightRuntime().catch((error) =>
          fastify.log.error(
            { err: error },
            "Failed to finalize managed Playwright runtime initialization",
          ),
        );
        void sreAgentService
          .finalize()
          .catch((error) =>
            fastify.log.error(
              { err: error },
              "Failed to finalize the SRE agent",
            ),
          );
      };

      McpServerRuntimeManager.onRuntimeStartupError = (error: Error) => {
        fastify.log.error(
          `MCP Server Runtime failed to initialize: ${error.message}`,
        );
        // Don't exit the process, allow the server to continue
        // MCP servers can be started manually later
      };

      // Start the runtime in the background (non-blocking)
      McpServerRuntimeManager.start().catch((error) => {
        fastify.log.error("Failed to start MCP Server Runtime:", error.message);
      });
    } catch (error) {
      fastify.log.error(
        `Failed to import MCP Server Runtime: ${
          error instanceof Error ? error.message : "Unknown error"
        }`,
      );
      // Continue server startup even if MCP runtime fails
    }
  } else {
    fastify.log.info(
      "MCP Server Runtime is disabled as there is no K8s config available. Local MCP servers will not be available.",
    );
    void PlaywrightRuntimeModel.retireLegacyInstallations().catch((error) =>
      fastify.log.error(
        { err: error },
        "Failed to retire legacy Playwright installations",
      ),
    );
  }
};

/**
 * What every backend process adds to its error reports: the installation and
 * deployment they come from, and what the process can say about its work in
 * the memory history it keeps (see `memoryFlightRecorder`). Requests and
 * tasks register themselves there.
 */
function startProcessDiagnostics(): void {
  void productAnalytics
    .instanceIdOrNull()
    .then((instanceId) => tagErrorReportsWithDeployment({ instanceId }));
  memoryFlightRecorder.registerWorkloadSource("database", () => {
    const pool = getPoolStats();
    return pool
      ? [
          `database pool: open=${pool.totalCount} idle=${pool.idleCount} waiting=${pool.waitingCount} max=${pool.maxSize}`,
        ]
      : [];
  });
}

const startWebServer = async () => {
  const fastify = createFastifyInstance();
  const startupHealth = createStartupHealthServer();

  registerRequestLogging(fastify);
  registerRequestTracking(fastify);

  /**
   * Setup Sentry error handler for Fastify
   * This should be done after creating the instance but before registering routes
   */
  if (observability.sentry.enabled) {
    Sentry.setupFastifyErrorHandler(fastify);
  }

  if (config.maintenanceMode) {
    await registerMaintenanceModeRoutes(fastify);
    const deprecatedPorts = deprecatedPortListeners(fastify);
    await fastify.listen({ port, host });
    await deprecatedPorts.listen();
    fastify.log.info(`${name} started in maintenance mode on port ${port}`);
    registerWebServerShutdown(fastify);
    return;
  }

  /**
   * The auth plugin is responsible for authentication and authorization checks
   *
   * In addition, it decorates the request object with the user and organizationId
   * such that they can easily be handled inside route handlers
   * by simply using the request.user and request.organizationId decorators
   */
  fastify.register(fastifyAuthPlugin);

  /**
   * Enterprise license middleware to enforce license requirements on certain routes.
   * This should be registered before routes to ensure enterprise-only features are checked properly.
   */
  fastify.register(enterpriseLicenseMiddleware);

  // Extend the audit registry and audit decisions with EE entries
  // (identity providers) if applicable, then register the audit hooks.
  // Done before routes so the hooks are active for all subsequent requests.
  await initAuditRegistry();
  await initAuditDecisions();
  registerAuditLogHook(fastify);
  // After the hooks that read a response body as text.
  registerApiCompression(fastify);

  try {
    // Large upgrades may outlast Kubernetes' startup probe budget. Serve only
    // liveness until the real API is ready; /ready and every API return 503.
    const startupDeprecatedPorts = deprecatedPortListeners(startupHealth);
    await startupHealth.listen({ port, host });
    await startupDeprecatedPorts.listen();
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    // Fails startup when retention windows are configured without a license —
    // an operator relying on retention for compliance must never run with it
    // silently disabled.
    assertRetentionConfigLicensed();
    // SPDX-SnippetEnd

    // Initialize database connection first
    await initializeDatabase();
    void warnIfConnectionDemandExceedsServer();

    // Start the cache manager before seeding: seeding invalidates cached
    // entries, and against an unstarted manager those deletes are skipped.
    cacheManager.start();

    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    // Fail-closed content-key verification, before any write could encrypt
    // (or silently plaintext) interaction/message content.
    await verifyContentEncryptionKey();
    verifyEncryptedChatConfig();
    // SPDX-SnippetEnd

    await seedRequiredStartingData();

    // Move tools whose names were cut and hashed to fit the 64-character
    // limit (and apps' launch tools) to their catalog item's allocated
    // prefix, before OpenAPPA reads tool prefixes below.
    const renamedToolCatalogIds = await reconcileCatalogToolPrefixes().catch(
      (error) => {
        logger.error({ error }, "Failed to reconcile catalog tool prefixes");
        return [];
      },
    );
    for (const catalogId of renamedToolCatalogIds) {
      trackBackgroundWork(
        openappaBatteriesService.onCatalogToolsChanged(catalogId),
      );
    }

    // Carry the legacy OpenAPPA battery installs into the policy text, before
    // the runtime opens and before the periodic recompile is registered below:
    // a recompose rewrites those rows from the text and deletes every row the
    // text does not declare.
    await declareOpenappaInstalls();
    void recompileAllOnStart();
    void startOpenappaRuntime();

    // With basic auth disabled, a password session that predates the flag
    // would otherwise stay valid until it expired. Runs after seeding so the
    // bootstrap admin exists first (and is itself swept when it has no
    // federated account, which is the intent).
    await revokeBasicAuthOnlySessions();

    // Sync system API keys for keyless providers (Vertex AI, vLLM, Ollama, Bedrock)
    const defaultOrg = await OrganizationModel.getFirst();
    if (defaultOrg) {
      await systemKeyManager.syncSystemKeys(defaultOrg.id).catch((error) => {
        logger.error(
          { error: error instanceof Error ? error.message : String(error) },
          "Failed to sync system API keys on startup",
        );
      });
    }

    // Start the enterprise tier service so it has a fresh user count
    // before the first request hits a license-gated route.
    await enterpriseTier.start();

    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    // Complete the one-time permission upgrade before admitting API traffic.
    await ensureScopedResourcePermissionCutover();
    // Runtimes locked before runtime permissions become those permissions.
    await ensureAgentRuntimeLockUpgrade();
    // Service accounts the deployment declares (Helm bootstrap), after the
    // license is known so federated credentials can be created.
    await bootstrapServiceAccounts();
    // SPDX-SnippetEnd

    // Initialize metrics with keys of custom agent labels
    // Set OpenMetrics content type to enable exemplar support on histograms
    const promClient = await import("prom-client");
    // eslint-disable-next-line -- default register is typed as Registry<PrometheusContentType> but setContentType accepts both at runtime
    (promClient.default.register.setContentType as (ct: string) => void)(
      promClient.default.Registry.OPENMETRICS_CONTENT_TYPE,
    );

    const labelKeys = await initializeObservabilityMetrics();

    // Start metrics server
    await startMetricsServer();

    // Poll the org-wide active-user count for the `llm_active_users` gauge.
    // Only the API process collects it: the value is derived from the shared
    // database, so extra replicas would repeat the same query for the same
    // answer.
    activeUsersMetricCollector.start();

    // Register sandbox proxy route on the main server (single-port setup).
    // Iframe isolation comes from the sandbox attribute (no allow-same-origin → opaque origin).
    registerSandboxRoute(fastify);

    logger.debug(
      `Observability initialized with ${labelKeys.length} agent label keys`,
    );

    instanceAnalyticsService.start().catch((error) => {
      logger.debug({ err: error }, "Failed to track instance analytics");
    });

    rumExporter.initialize();

    startMcpServerRuntime(fastify);
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    // Wire pooled-connection invalidation to hibernation events. Done here —
    // not at mcp-client module scope — because the manager module sits in an
    // import cycle with mcp-client.
    registerMcpClientHibernationInvalidation();
    // SPDX-SnippetEnd

    // Start the sandboxed code runtime in the background (non-blocking pre-warm).
    skillSandboxRuntimeService.init().catch(() => {
      // The sandbox runtime logs its own failure to initialize.
    });

    // Eagerly apply the sandbox egress policy for every environment and every
    // organization's default, so no sandbox starts before its policy.
    void codeSandboxManager.reconcileAll();

    // Initialize incoming email provider (if configured)
    // This handles auto-setup of webhook subscription if ARCHESTRA_AGENTS_INCOMING_EMAIL_OUTLOOK_WEBHOOK_URL is set
    await initializeEmailProvider();

    // Initialize chatops providers (MS Teams, Slack, etc.)
    // Seeds DB from env vars on first run, then loads config from DB.
    await chatOpsManager.initialize();

    // Bring up the ngrok tunnel (if ARCHESTRA_NGROK_AUTH_TOKEN is set) so the
    // instance is reachable from the Internet for inbound chatops webhooks.
    await ngrokTunnelManager.initialize();

    // Opt-in periodic re-discovery of installed MCP servers' tools
    // (no-op unless ARCHESTRA_MCP_SERVER_TOOLS_REFRESH_INTERVAL_MINUTES is set).
    mcpToolsRefreshManager.start();

    // Roll local MCP servers whose `:latest` (or untagged) image moved in the
    // registry (ARCHESTRA_ORCHESTRATOR_MCP_IMAGE_UPDATE_CHECK_INTERVAL_MINUTES,
    // 0 disables).
    mcpImageUpdateChecker.start();

    // Serve the newest desktop release from GitHub instead of the pinned one
    // (ARCHESTRA_CLI_FOLLOW_LATEST_RELEASE, staging only).
    latestReleaseFollower.start();

    // Post-TTL lifecycle for gateway-minted MCP tasks: mark expired orphans
    // failed, purge rows past the retention grace (the two steps the Tasks
    // extension sanctions).
    mcpGatewayTaskReaper.start();

    // Start task queue worker for knowledge base connector syncs and embeddings
    // In "web" mode, a separate worker Deployment handles background jobs
    if (shouldRunWorker) {
      registerTaskHandlers(taskQueueService);
      registerLlmBatchTaskHandlers(taskQueueService);
      await taskQueueService.seedPeriodicTasks();
      taskQueueService.startWorker();
      // Fire-and-forget index maintenance, all concurrent (non-write-blocking):
      // drop the legacy interactions payload indexes on deployments upgrading
      // from before migration 0116 stopped creating them, and build the
      // agent_tools, mcp_server, interactions and mcp_tool_calls lookup
      // indexes (the session-preview backfill, passthrough-key and
      // "Last active" indexes). Idempotent;
      // errors are logged inside and retried next boot.
      void dropLegacyPayloadTrgmIndexes();
      void createAgentToolsIndexes();
      void createMcpServerIndexes();
      // Fold pre-existing interactions into the session head table in
      // bounded batches; the session list scans interactions until it is done.
      void InteractionSessionHeadModel.backfill();
      void createInteractionsIndexes();
      void createMcpToolCallsIndexes();
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      void dropContentTrgmIndexesUnderEncryption();
      // SPDX-SnippetEnd
    }

    // Background job to renew email subscriptions before they expire
    const emailRenewalIntervalId = setInterval(() => {
      renewEmailSubscriptionIfNeeded().catch((error) => {
        logger.error(
          { error: error instanceof Error ? error.message : String(error) },
          "Failed to run email subscription renewal check",
        );
      });
    }, EMAIL_SUBSCRIPTION_RENEWAL_INTERVAL);

    // Background job to clean up old processed email records
    const processedEmailCleanupIntervalId = setInterval(() => {
      cleanupOldProcessedEmails().catch((error) => {
        logger.error(
          { error: error instanceof Error ? error.message : String(error) },
          "Failed to run processed email cleanup",
        );
      });
    }, PROCESSED_EMAIL_CLEANUP_INTERVAL_MS);

    // Safety net for chat runs orphaned 'running' by a hard kill that skipped
    // graceful shutdown. Registered only on the web server (workers never create
    // chat runs); every web replica runs it, which is safe because the underlying
    // UPDATE is filtered on status='running' and is idempotent across pods.
    const activeChatRunReaperIntervalId = setInterval(() => {
      void activeChatRunService.reapStaleRuns();
    }, ACTIVE_CHAT_RUN_REAPER_INTERVAL_MS);

    // Same safety net for A2A task runs: the service owns its own interval
    // (it also prunes terminal event logs), started here unconditionally so
    // orphaned tasks get settled even on pods that never start a run.
    a2aTaskRunService.startMaintenance();
    // Agent Runtime is available once the orchestrator reaches a cluster;
    // this check also starts the built-in Sandbox controller. The loops below
    // start regardless and idle until the cluster answers.
    agentSandboxApi.checkAtStartup();
    // A missing RuntimeClass would leave every unprivileged run waiting for a
    // pod Kubernetes refuses to create; say so at startup, not per run.
    void agentRuntimeClassDetector.checkAtStartup();
    agentRunReconciler.start();
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    agentImagePrefetcher.start();
    // SPDX-SnippetEnd
    agentWarmPoolManager.start();
    retiredNamespaceDrainer.start();

    /**
     * Here we don't expose the metrics endpoint on the main API port, but we do collect metrics
     * inside of this server instance. Metrics are actually exposed on a different port
     * (9050; see above in startMetricsServer)
     */
    await registerMetricsPlugin(fastify, false);

    // Register CORS plugin to allow cross-origin requests. The policy is
    // resolved per request:
    //   - the browser-facing OAuth `authorize` endpoint gets CORS disabled
    //     (no Access-Control-Allow-Origin): it is only ever a top-level
    //     navigation carrying the session cookie, so the browser blocks any
    //     cross-origin fetch while navigation still works — and it needs no
    //     configured-origin allow-list. See isOAuthAuthorizePath.
    //   - the public OAuth authorization-server endpoints get a permissive,
    //     credential-less policy (reflect any origin) so browser-based MCP
    //     clients on arbitrary origins can complete the OAuth handshake.
    //   - every other route keeps the restricted, credentialed policy bound to
    //     the configured origins. See isPublicOAuthCorsPath for the rationale.
    const restrictedCorsOptions = (
      req: FastifyRequest,
    ): FastifyCorsOptions => ({
      origin: allowedOriginsFor(req),
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: [
        "Content-Type",
        "X-Requested-With",
        "Cookie",
        apiKeyAuthorizationHeaderName,
      ],
      exposedHeaders: ["Set-Cookie"],
      credentials: true,
    });
    const publicOAuthCorsOptions: FastifyCorsOptions = {
      origin: true,
      methods: ["GET", "POST", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization"],
      credentials: false,
    };
    // `origin: false` makes @fastify/cors emit no Access-Control-Allow-Origin,
    // which disables CORS for the route: cross-origin fetches are blocked by the
    // browser, while top-level navigation (how `authorize` is actually reached)
    // is unaffected.
    const authorizeDisabledCorsOptions: FastifyCorsOptions = {
      origin: false,
    };
    await fastify.register(
      fastifyCors,
      createOAuthAwareCorsDelegate({
        restricted: restrictedCorsOptions,
        publicOAuth: publicOAuthCorsOptions,
        authorizeDisabled: authorizeDisabledCorsOptions,
      }),
    );

    logger.debug(
      {
        corsOrigins,
        trustedOrigins: config.auth.trustedOrigins,
      },
      "CORS and trusted origins configured",
    );

    // Register formbody plugin to parse application/x-www-form-urlencoded bodies
    // This is required for SAML callbacks which use form POST binding
    await fastify.register(fastifyFormbody);

    /**
     * Register openapi spec
     * https://github.com/fastify/fastify-swagger?tab=readme-ov-file#usage
     *
     * NOTE: Note: @fastify/swagger must be registered before any routes to ensure proper route discovery. Routes
     * registered before this plugin will not appear in the generated documentation.
     */
    await registerSwaggerPlugin(fastify);

    // Register routes
    fastify.get(
      "/openapi.json",
      createCachedOpenApiRouteHandler({
        buildDocument: () => enrichOpenApiWithRbac(fastify.swagger()),
        getCacheKey: () => JSON.stringify(archestraMcpBranding.identity),
      }),
    );

    if (enableE2eTestEndpoints) {
      fastify.get("/test", async () => ({
        value: testValue,
        mcpIdleHibernation: {
          windowSeconds: config.orchestrator.mcpIdleHibernation.windowSeconds,
          lastUsedRefreshIntervalMs:
            config.orchestrator.mcpIdleHibernation.lastUsedRefreshIntervalMs,
          demandHeartbeatIntervalMs:
            config.orchestrator.mcpIdleHibernation.demandHeartbeatIntervalMs,
          sweepIntervalMs:
            Math.min(
              config.orchestrator.mcpIdleHibernation.windowSeconds / 2,
              60,
            ) * 1000,
        },
      }));
    }

    // Register all API routes (eeRoutes already loaded at module level)
    await registerApiRoutes(fastify);

    // The frontend: static files, a document per page, and the not-found
    // page. After the API routes, so a page can never take an API route's URL.
    if (config.frontend.enabled) await registerSpa(fastify);

    const deprecatedPorts = deprecatedPortListeners(fastify);
    await fastify.ready();
    await startupHealth.close();
    await fastify.listen({ port, host });
    const deprecatedPortServers = await deprecatedPorts.listen();
    fastify.log.info(`${name} started on port ${port}`);
    // Lets operators confirm an override without waiting for a reply to hit
    // the limit.
    logger.info(
      { stdioMaxMessageBytes: config.mcpGateway.stdioMaxMessageBytes },
      "Stdio MCP server replies larger than this are dropped (ARCHESTRA_MCP_GATEWAY_STDIO_MAX_MESSAGE_BYTES)",
    );

    // If the previous container instance died abnormally (e.g. OOMKilled),
    // it could not report its own death — surface it now. Fire-and-forget.
    startProcessDiagnostics();
    memoryFlightRecorder.registerWorkloadSource("websockets", () => [
      `websockets open=${websocketService.openConnectionCount()}`,
    ]);
    void reportAbnormalPreviousTermination();

    // Optional dedicated listener aliasing the MS Teams webhook on its own
    // port (see startPublicEndpointsServer).
    await startPublicEndpointsServer();

    // Start WebSocket server using the same HTTP server
    websocketService.start(fastify.server, ...deprecatedPortServers);
    fastify.log.debug("WebSocket service started");

    registerWebServerShutdown(fastify, {
      emailRenewalIntervalId,
      processedEmailCleanupIntervalId,
      activeChatRunReaperIntervalId,
    });
    // A cluster supervisor must wait for initialization, not the temporary
    // startup-health listener that opens this same port before seeding.
    if (isWorker) process.send?.({ type: "archestra.web.ready" });
  } catch (err) {
    await startupHealth.close();
    fastify.log.error(err);
    process.exit(1);
  }
};

async function registerMaintenanceModeRoutes(
  fastify: FastifyInstanceWithZod,
): Promise<void> {
  await fastify.register(
    fastifyCors,
    () =>
      (
        req: FastifyRequest,
        callback: (err: Error | null, options: FastifyCorsOptions) => void,
      ) => {
        callback(null, {
          origin: allowedOriginsFor(req),
          methods: ["GET", "OPTIONS"],
          allowedHeaders: [
            "Content-Type",
            "X-Requested-With",
            "Cookie",
            apiKeyAuthorizationHeaderName,
          ],
          exposedHeaders: ["Set-Cookie"],
          credentials: true,
        });
      },
  );
  await fastify.register(routes.healthRoutes);
  await fastify.register(publicConfigRoutes);
}

function allowedOriginsFor(req: FastifyRequest): string[] {
  const forwardedHost = req.headers["x-forwarded-host"];
  return resolveAllowedOrigins({
    configuredOrigins: corsOrigins,
    forwardedHost: Array.isArray(forwardedHost)
      ? forwardedHost[0]
      : forwardedHost,
    host: req.headers.host,
  });
}

function registerWebServerShutdown(
  fastify: FastifyInstanceWithZod,
  intervalIds: {
    emailRenewalIntervalId?: NodeJS.Timeout;
    processedEmailCleanupIntervalId?: NodeJS.Timeout;
    activeChatRunReaperIntervalId?: NodeJS.Timeout;
  } = {},
): void {
  let shuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    fastify.log.info(`Received ${signal}, shutting down gracefully...`);
    // Socket and polling events do not pass through Fastify's admission hook.
    // Stop their intake synchronously before the loopback gateway starts draining.
    const stoppedChatOps = chatOpsManager.beginShutdown();
    beginLlmProxyDrain(fastify);
    if (publicEndpointsServerInstance)
      beginLlmProxyDrain(publicEndpointsServerInstance);
    // Reserve cleanup time beyond HTTP draining and any worker task shutdown.
    const shutdownDeadline = setTimeout(() => {
      fastify.log.error("Graceful shutdown timed out");
      process.exit(1);
    }, shutdownTimeoutMs());
    shutdownDeadline.unref();

    // Stop accepting new runs before snapshotting, so nothing created after this
    // point escapes the cleanup below.
    const stoppedWorker = shouldRunWorker
      ? taskQueueService.stopWorker()
      : Promise.resolve();
    activeChatRunService.beginShutdown();
    agentRunReconciler.stop();
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    agentImagePrefetcher.stop();
    // SPDX-SnippetEnd
    agentWarmPoolManager.stop();
    retiredNamespaceDrainer.stop();

    // Fail this pod's in-flight chat runs first: a long SSE stream keeps Fastify
    // connections open, so waiting for fastify.close() risks SIGKILL before the
    // runs are freed, leaving their conversations blocked until the reaper runs.
    // This is a single fast UPDATE, bounded so a slow DB cannot stall shutdown.
    await Promise.race([
      Promise.all([
        activeChatRunService.failInFlightRuns().catch((error) => {
          fastify.log.error({ error }, "Failed to fail in-flight chat runs");
        }),
        // Same reasoning for A2A task runs: settle this pod's WORKING tasks
        // to FAILED now, instead of leaving clients polling until the reaper.
        a2aTaskRunService.failInFlightRuns().catch((error) => {
          fastify.log.error(
            { error },
            "Failed to fail in-flight A2A task runs",
          );
        }),
      ]),
      new Promise<void>((resolve) =>
        setTimeout(resolve, SHUTDOWN_CLEANUP_TIMEOUT_MS),
      ),
    ]);

    try {
      await Promise.all([
        drainLlmProxyRequests(fastify),
        publicEndpointsServerInstance
          ? drainLlmProxyRequests(publicEndpointsServerInstance)
          : Promise.resolve(),
        stoppedWorker,
        stoppedChatOps,
      ]);
      if (intervalIds.activeChatRunReaperIntervalId) {
        clearInterval(intervalIds.activeChatRunReaperIntervalId);
      }
      if (metricsServerInstance) {
        await metricsServerInstance.close();
        fastify.log.info("Metrics server closed");
      }

      if (publicEndpointsServerInstance) {
        await publicEndpointsServerInstance.close();
        fastify.log.info("Public-endpoints listener closed");
      }

      // A run or chat aborted by shutdown leaves its loopback connections
      // open, and close() waits on them until the forced exit, which skips the
      // cleanup below. The request drain has finished, so nothing is cut short.
      // WebSockets are closed first: closeAllConnections() does not reach them.
      websocketService.stop();
      fastify.server.closeAllConnections();
      await fastify.close();
      fastify.log.info("Main server closed");
      await drainBackgroundWork();

      if (intervalIds.emailRenewalIntervalId) {
        clearInterval(intervalIds.emailRenewalIntervalId);
      }
      if (intervalIds.processedEmailCleanupIntervalId) {
        clearInterval(intervalIds.processedEmailCleanupIntervalId);
      }

      // Stop accepting new skill-sandbox runs
      await skillSandboxRuntimeService.shutdown();

      mcpToolsRefreshManager.stop();

      stopSharedEnvironmentReplicaSweep();

      mcpImageUpdateChecker.stop();

      latestReleaseFollower.stop();

      mcpGatewayTaskReaper.stop();

      instanceAnalyticsService.stop();

      // Flush any buffered RUM events before the process exits.
      await rumExporter.shutdown();

      activeUsersMetricCollector.stop();

      const completedCleanups = new Set<
        "emailProvider" | "chatOps" | "ngrok"
      >();
      const cleanupPromise = Promise.allSettled([
        cleanupEmailProvider().then(() => {
          completedCleanups.add("emailProvider");
          fastify.log.info("Email provider cleanup completed");
        }),
        chatOpsManager.cleanup().then(() => {
          completedCleanups.add("chatOps");
          fastify.log.info("ChatOps provider cleanup completed");
        }),
        ngrokTunnelManager.cleanup().then(() => {
          completedCleanups.add("ngrok");
          fastify.log.info("ngrok tunnel cleanup completed");
        }),
      ]).then(() => "completed" as const);

      const allCleanupNames = ["emailProvider", "chatOps", "ngrok"] as const;
      const result = await Promise.race([
        cleanupPromise,
        new Promise<"timeout">((resolve) =>
          setTimeout(() => resolve("timeout"), SHUTDOWN_CLEANUP_TIMEOUT_MS),
        ),
      ]);

      if (result === "timeout") {
        const pendingCleanups = allCleanupNames.filter(
          (cleanupName) => !completedCleanups.has(cleanupName),
        );
        fastify.log.warn(
          { pendingCleanups },
          "Cleanup timed out, proceeding with shutdown",
        );
      }

      await drainBackgroundWork();
      await mcpClient.disconnectAll();
      await drainBackgroundWork();
      cacheManager.shutdown();
      await flushShutdownTelemetry();
      clearTimeout(shutdownDeadline);
      process.exit(0);
    } catch (error) {
      clearTimeout(shutdownDeadline);
      fastify.log.error({ error }, "Error during shutdown");
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
}

/**
 * Starts the process in worker-only mode.
 * Processes background jobs from the postgres queue without starting the HTTP API server.
 * Used in Helm deployments where the worker runs as a separate Deployment.
 */
const startWorker = async () => {
  logger.info("Starting in worker-only mode (ARCHESTRA_PROCESS_TYPE=worker)");

  try {
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    // Same gate as `start` — the retention sweep runs on the worker.
    assertRetentionConfigLicensed();
    // SPDX-SnippetEnd

    await initializeDatabase();

    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    // Workers write messages and interactions (scheduled runs, triggers), so
    // the content-key guard must hold here too.
    await verifyContentEncryptionKey();
    verifyEncryptedChatConfig();
    // SPDX-SnippetEnd
    cacheManager.start();
    await enterpriseTier.start();

    // Sync Archestra MCP branding so the worker recognises branded tool names
    // (e.g. "archestra_staging__todo_write") when executing scheduled tasks.
    // Without this, isToolName() only matches the default "archestra__" prefix
    // and builtin tools fall through to mcpClient.executeToolCallForOwner() which fails
    // because they have credentialResolutionMode "static" with no mcpServerId.
    const organization = await OrganizationModel.getFirst();
    archestraMcpBranding.syncFromOrganization(organization);

    // Set OpenMetrics content type to enable exemplar support
    const promClient = await import("prom-client");
    // eslint-disable-next-line -- default register is typed as Registry<PrometheusContentType> but setContentType accepts both at runtime
    (promClient.default.register.setContentType as (ct: string) => void)(
      promClient.default.Registry.OPENMETRICS_CONTENT_TYPE,
    );

    const labelKeys = await initializeObservabilityMetrics({
      includeMcpMetrics: true,
      includeAgentRunMetrics: false,
    });
    initializeProcessMetrics();

    // The periodic recompile is one of the handlers registered below, and it
    // deletes every install row the policy text does not declare: the worker
    // carries the legacy rows into the text first, exactly as `start` does.
    await declareOpenappaInstalls();
    void recompileAllOnStart();
    void startOpenappaRuntime();

    registerTaskHandlers(taskQueueService);
    registerLlmBatchTaskHandlers(taskQueueService);
    await taskQueueService.seedPeriodicTasks();
    taskQueueService.startWorker();
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    // Worker task handlers call MCP servers through mcp-client too — wire its
    // pooled-connection invalidation to hibernation events (see `start`).
    registerMcpClientHibernationInvalidation();
    // The idle sweeper runs on the web replicas, but it decides from a row
    // THIS process's calls keep honest. Without the heartbeat, a worker-side
    // call that outlives the idle window — an MCP Task makes that ordinary —
    // ages out of its own protection: the worker's active counter is invisible
    // cross-process, and the web sweeper hibernates the pod mid-call.
    // Heartbeat only; a worker never sweeps. Keep this running across rolling
    // configuration changes because web replicas with the previous flags can
    // still be sweeping from the same database timestamp.
    mcpActiveUseTracker.start();
    // The mirror-image staleness: a web replica can hibernate a deployment this
    // worker woke. Watchers therefore stay active across flag skew too;
    // reconcile/sweep remain web-side.
    McpServerRuntimeManager.startStateWatchersOnly();
    // SPDX-SnippetEnd
    // See the shouldRunWorker branch in `start` — same index maintenance,
    // for the dedicated worker Deployment.
    void dropLegacyPayloadTrgmIndexes();
    void createAgentToolsIndexes();
    void createMcpServerIndexes();
    void InteractionSessionHeadModel.backfill();
    void createInteractionsIndexes();
    void createMcpToolCallsIndexes();
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    void dropContentTrgmIndexesUnderEncryption();
    // SPDX-SnippetEnd

    // Pre-warm the code runtime so scheduled agents avoid a cold first run.
    skillSandboxRuntimeService.init().catch(() => {
      // The sandbox runtime logs its own failure to initialize.
    });

    // Eagerly apply per-environment and per-organization sandbox egress
    // policies.
    void codeSandboxManager.reconcileAll();

    // Worker server for Kubernetes probes, Prometheus scraping,
    // and LLM Proxy / MCP Gateway routes for A2A and scheduled task execution.
    // These routes handle their own auth (Bearer tokens / API keys) and are
    // not reachable from outside the pod — the K8s Service only targets platform pods.
    const healthServer = createFastifyInstance();
    registerRequestTracking(healthServer);

    healthServer.get("/health", async () => ({ status: "ok" }));
    healthServer.get("/ready", async (_request, reply) => {
      const dbHealthy = await isDatabaseHealthy();
      if (!dbHealthy) {
        return reply.status(503).send({ status: "error", reason: "database" });
      }
      const openappa = await openappaReadiness();
      switch (openappa.state) {
        case "disabled":
        case "ready":
          return { status: "ok" };
        case "starting":
        case "unavailable":
          return reply
            .status(503)
            .send({ status: "error", reason: "openappa" });
      }
    });

    // Auth plugin decorates request.user / request.organizationId which route
    // handlers reference. The proxy and gateway routes are skipped by the auth
    // check (shouldSkipAuthCheck) but the decorators must exist.
    healthServer.register(fastifyAuthPlugin);

    // Register LLM Proxy and MCP Gateway routes so executeA2AMessage can call
    // localhost instead of requiring the platform service URL.
    await registerWorkerRoutes(healthServer);

    await registerStandaloneMetricsEndpoint({
      fastify: healthServer,
      enableDefaultMetrics: false,
    });

    const workerDeprecatedPorts = deprecatedPortListeners(healthServer);
    await healthServer.listen({ port: port, host });
    await workerDeprecatedPorts.listen();
    logger.info(
      `Worker server started on port ${port} with ${labelKeys.length} agent label keys`,
    );

    // A worker killed for its memory limit is as silent as a web pod: report
    // it from the worker that replaces it.
    startProcessDiagnostics();
    void reportAbnormalPreviousTermination();

    let shuttingDown = false;
    const gracefulShutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info(`Worker received ${signal}, shutting down...`);
      beginLlmProxyDrain(healthServer);
      const forceExitTimeout = setTimeout(() => {
        logger.warn("Worker shutdown timed out, forcing exit");
        process.exit(1);
      }, shutdownTimeoutMs());
      const stoppedWorker = taskQueueService.stopWorker();

      try {
        await Promise.all([drainLlmProxyRequests(healthServer), stoppedWorker]);
        // A run aborted at the worker deadline leaves its loopback connections
        // open, and close() waits on them until the forced exit. Everything
        // admitted has finished by now, so nothing is cut short.
        healthServer.server.closeAllConnections();
        await healthServer.close();
        await drainBackgroundWork();
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        mcpActiveUseTracker.stop();
        // SPDX-SnippetEnd
        await skillSandboxRuntimeService.shutdown();
        await drainBackgroundWork();
        await mcpClient.disconnectAll();
        await drainBackgroundWork();
        cacheManager.shutdown();
        await flushShutdownTelemetry();
        clearTimeout(forceExitTimeout);
        process.exit(0);
      } catch (error) {
        clearTimeout(forceExitTimeout);
        logger.error({ error }, "Worker shutdown error");
        process.exit(1);
      }
    };

    process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
    process.on("SIGINT", () => gracefulShutdown("SIGINT"));
  } catch (err) {
    logger.error(err, "Worker failed to start");
    process.exit(1);
  }
};

// A rejected promise nothing awaits is logged here and keeps the server alive.
// Sentry reports the rejection itself, through the same filter as request
// errors.
process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason }, "Unhandled promise rejection");
});

/**
 * Only start the server if this file is being run directly (not imported)
 * This allows other scripts to import helper functions without starting the server
 */
if (isMainModule) {
  try {
    validateShutdownPodGrace(
      config.shutdown.podGraceSeconds,
      config.shutdown.drainSeconds,
      config.shutdown.cleanupSeconds,
      config.kb.taskWorkerShutdownTimeoutSeconds,
    );
    if (shouldRunWorker && !shouldRunWebServer) {
      await startWorker();
    } else if (shouldRunWebServer) {
      await startWebServer();
    }
  } catch (error) {
    logger.error({ err: error }, "Server failed to start");
    process.exit(1);
  }
}
