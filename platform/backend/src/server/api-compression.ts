import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  isApiRequestUrl,
  isJsonContentType,
} from "@/middleware/browser-api-document";
import { compressText } from "./spa/compress";

/**
 * Compresses the JSON the REST API answers with, for a client that accepts
 * Brotli or gzip. Nothing in front of the backend does it, and the app's
 * lists and polls are JSON that shrinks several times over.
 *
 * Only a body the route has already serialized to a string is touched: a
 * stream (server-sent events, downloads) and a route that writes to the raw
 * response pass through as they are, and so do the LLM proxy and MCP gateway,
 * which are not under `/api`.
 *
 * Register it after the hooks that read a response body as text: `onSend`
 * hooks run in the order they were added, and those after this one are
 * handed the compressed bytes.
 */
export function registerApiCompression(fastify: FastifyInstance): void {
  fastify.addHook("onSend", (request, reply, payload, done) => {
    if (typeof payload !== "string" || !isCompressible(request, reply)) {
      done();
      return;
    }
    // The answer depends on the request's Accept-Encoding, compressed or not.
    void reply.header("Vary", varyWithAcceptEncoding(reply.getHeader("vary")));
    compressText(payload, request.headers["accept-encoding"]).then(
      ({ body, encoding }) => {
        if (!encoding) {
          done();
          return;
        }
        void reply.header("Content-Encoding", encoding);
        void reply.removeHeader("content-length");
        done(null, body);
      },
      // Compression must never turn an answer into an error.
      () => done(),
    );
  });
}

// === Internal helpers

function isCompressible(request: FastifyRequest, reply: FastifyReply): boolean {
  return (
    request.method !== "HEAD" &&
    isApiRequestUrl(request.url) &&
    !reply.raw.headersSent &&
    !reply.hasHeader("content-encoding") &&
    isJsonContentType(reply.getHeader("content-type"))
  );
}

function varyWithAcceptEncoding(current: unknown): string {
  const values = [current]
    .flat()
    .filter((value) => typeof value === "string" || typeof value === "number")
    .flatMap((value) => String(value).split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  if (values.includes("*")) return "*";
  if (!values.some((value) => value.toLowerCase() === "accept-encoding")) {
    values.push("Accept-Encoding");
  }
  return values.join(", ");
}
