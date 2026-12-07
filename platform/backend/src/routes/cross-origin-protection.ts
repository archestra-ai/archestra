import type { FastifyInstance } from "fastify";

import { isCrossOriginRequestAllowed } from "@/config";

import { isPublicOAuthCorsPath, isSamlAssertionPost } from "./oauth-cors";

/**
 * Refuses state-changing requests (POST, PUT, PATCH, DELETE) that carry
 * cookies and come from a page on another origin — see
 * isCrossOriginRequestAllowed. The public OAuth endpoints and the SAML
 * assertion POST are exempt: neither acts on the session cookie.
 */
export function registerCrossOriginProtection(
  fastify: FastifyInstance,
  configuredOrigins: string[],
): void {
  fastify.addHook("onRequest", async (request, reply) => {
    if (SAFE_METHODS.has(request.method)) return;
    if (isPublicOAuthCorsPath(request.url) || isSamlAssertionPost(request)) {
      return;
    }
    if (
      isCrossOriginRequestAllowed({
        headers: request.headers,
        configuredOrigins,
      })
    ) {
      return;
    }

    request.log.warn(
      {
        origin: request.headers.origin,
        secFetchSite: request.headers["sec-fetch-site"],
      },
      "Refused cross-origin request carrying cookies",
    );
    return reply.code(403).send({
      error: {
        message: "Cross-origin request refused",
        type: "api_authorization_error",
      },
    });
  });
}

// === internal ===

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
