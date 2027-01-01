import { OAUTH_ISSUER_ROOT_ALIASES } from "@archestra/shared/oauth";
import Fastify, { type FastifyRequest, LogController } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { a2aOAuthExecutionReference } from "@/clients/a2a-oauth-execution";
import config from "@/config";
import logger from "@/logging";
import {
  getBrowserApiFaviconHref,
  isApiRequestUrl,
  isJsonContentType,
  renderBrowserApiDocument,
  shouldRenderBrowserApiDocument,
} from "@/middleware/browser-api-document";
import OrganizationModel from "@/models/organization";
import { tagErrorReports } from "@/observability/error-report-context";
import {
  applyAzureProxyDeployment,
  prepareAzureProxyIngress,
  rewriteAzureProxyUrl,
} from "@/routes/proxy/utils/azure-ingress";
import { rewriteConnectionProxySetupUrl } from "@/services/connection-proxy-setup-context";
import type { ApiError } from "@/types";
import { incomingRequestAbortTracker } from "@/utils/incoming-request-abort";
import { outboundRequestTargets } from "@/utils/network-errors";
import { registerLlmProxyDenialLog } from "./observability/llm-proxy-denial";
import { handleServerError } from "./server/error-handler";
import { registerLlmProxyDrain } from "./server/llm-proxy-drain";
import { llmProxyTiming } from "./server/llm-proxy-timing";
import { parseLoadedSourceMaps } from "./server/source-maps";

const BROWSER_API_FAVICON_HREF = Symbol("browserApiFaviconHref");

type BrowserApiRequest = FastifyRequest & {
  [BROWSER_API_FAVICON_HREF]?: string;
};

/** Sets up logging, Zod validation, response serialization, and shared hooks. */
export const createFastifyInstance = () => {
  // Lets the error handler name the host of a failed outbound request.
  outboundRequestTargets.install();
  const fastify = Fastify({
    loggerInstance: logger,
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: config.api.trustProxy,
    bodyLimit: config.api.bodyLimit,
    rewriteUrl: (request) => {
      if (request.url) request.url = toOriginForm(request.url);
      return rewriteOAuthIssuerRootAlias(
        rewriteAzureProxyUrl(request, rewriteConnectionProxySetupUrl(request)),
      );
    },
    // Held above the keep-alive timeout of any proxy or load balancer in front
    // of us, so the proxy never reuses a socket we are closing at that instant
    // (which reaches the client as an intermittent dropped request). See
    // parseKeepAliveTimeoutMs in config.ts.
    keepAliveTimeout: config.api.keepAliveTimeoutMs,
    // Some path params are opaque, base64url-encoded handles longer than
    // Fastify's 100-char default (e.g. skill-sandbox artifact `obj_` refs that
    // encode a scope + object key). Without this, such a request fails to match
    // its route and falls through to the auth hook, surfacing as a 403.
    routerOptions: {
      maxParamLength: 4096,
    },
  })
    .withTypeProvider<ZodTypeProvider>()
    .setValidatorCompiler(validatorCompiler)
    .setSerializerCompiler(serializerCompiler)
    .addHook("onRequest", (request, _reply, done) => {
      prepareAzureProxyIngress(request);
      a2aOAuthExecutionReference(request);
      incomingRequestAbortTracker.observe(request.raw);
      // The id request logs carry, so a report leads to its log lines.
      tagErrorReports({ request_id: request.id });
      done();
    })
    .addHook("preValidation", async (request) => {
      applyAzureProxyDeployment(request);
    })
    // Resolve white-label branding before a top-level API navigation reaches
    // onSend. Keeping onSend synchronous is required for routes (Better Auth)
    // that write directly to the raw response.
    .addHook("preHandler", (request, _reply, done) => {
      if (!shouldRenderBrowserApiDocument(request)) {
        done();
        return;
      }

      void OrganizationModel.getAppearanceSettings().then(
        ({ favicon }) => {
          (request as BrowserApiRequest)[BROWSER_API_FAVICON_HREF] =
            getBrowserApiFaviconHref(favicon);
          done();
        },
        () => done(),
      );
    })
    // REST API responses are per-user and must never be cached by
    // intermediaries. Reverse proxies/CDNs in front of a deployment default to
    // caching responses that carry no Cache-Control header, which replays one
    // user's stale GET body after their own writes (e.g. an /api/apps list
    // that keeps showing pre-pin state until a hard refresh). Routes that
    // intentionally cache set their own header, which wins.
    .addHook("onSend", (request, reply, _payload, done) => {
      if (isApiRequestUrl(request.url) && !reply.hasHeader("cache-control")) {
        void reply.header("Cache-Control", "no-store");
      }
      done();
    })
    // Raw JSON documents have no <head>, so user agents can fall back to an
    // origin-wide favicon cache. Render only top-level navigations as HTML with
    // an explicit versioned icon; fetch/XHR/API clients keep the original JSON.
    .addHook("onSend", (request, reply, payload, done) => {
      const browserRequest = request as BrowserApiRequest;
      const faviconHref = browserRequest[BROWSER_API_FAVICON_HREF];
      delete browserRequest[BROWSER_API_FAVICON_HREF];
      if (
        reply.raw.headersSent ||
        typeof payload !== "string" ||
        !faviconHref ||
        !isJsonContentType(reply.getHeader("content-type"))
      ) {
        done();
        return;
      }

      try {
        const document = renderBrowserApiDocument(payload, faviconHref);
        void reply.type("text/html; charset=utf-8");
        void reply.removeHeader("content-length");
        done(null, document);
      } catch {
        // Branding must never turn a successful API response into an error.
        done();
      }
    })
    // Runs inside listen() before the port opens; see parseLoadedSourceMaps.
    .addHook("onReady", (done) => {
      parseLoadedSourceMaps();
      done();
    })
    .setErrorHandler<ApiError | Error>(handleServerError);

  llmProxyTiming.register(fastify);
  registerLlmProxyDenialLog(fastify);
  registerLlmProxyDrain(fastify, config.shutdown.drainSeconds * 1000);
  return fastify;
};

/**
 * MCP clients that skip OAuth metadata discovery call the conventional
 * issuer-relative paths (`/authorize`, `/token`, `/register`) on the public
 * origin. The endpoints live under `/api/auth/oauth2/*`, so each alias is
 * routed as its canonical path. A rewrite, not a redirect: the method, body
 * and query stay as sent, so a POST to `/token` works in clients that do not
 * follow redirects.
 */
function rewriteOAuthIssuerRootAlias(url: string): string {
  const queryStart = url.indexOf("?");
  const pathname = queryStart === -1 ? url : url.slice(0, queryStart);
  const alias = OAUTH_ISSUER_ROOT_ALIASES.find(({ root }) => root === pathname);
  return alias
    ? `${alias.canonical}${queryStart === -1 ? "" : url.slice(queryStart)}`
    : url;
}

/**
 * An HTTP/1.1 server must accept a request target in absolute form
 * (`GET http://host/path HTTP/1.1`), and it names the same resource as its
 * path. The router matches it by path, but the provider passthrough proxies
 * forward `request.url` as is, and their upstream refuses a full URL as
 * "not a relative path", which answered 500. Every other rewrite here also
 * compares path prefixes. Only the scheme and authority are dropped: the path
 * keeps its exact bytes, so the proxies' traversal checks still see them.
 */
function toOriginForm(url: string): string {
  const authority = ABSOLUTE_FORM_AUTHORITY.exec(url);
  if (!authority) return url;
  const rest = url.slice(authority[0].length);
  return rest.startsWith("/") ? rest : `/${rest}`;
}

const ABSOLUTE_FORM_AUTHORITY = /^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i;

/** Type for the Fastify instance with Zod type provider. */
export type FastifyInstanceWithZod = ReturnType<typeof createFastifyInstance>;
