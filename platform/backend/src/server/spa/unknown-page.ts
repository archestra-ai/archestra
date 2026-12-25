import { BACKEND_PATH_PREFIXES } from "@archestra/shared/route-table";
import type { FastifyRequest } from "fastify";
import { isBackendPath } from "./reserved-paths";

/**
 * Whether a request no route matched is for a page: a GET or HEAD outside the
 * backend's namespaces. Such a request gets the public not-found page, signed
 * in or not, so the auth hook lets it through to the not-found handler.
 */
export function isUnknownPageRequest(request: FastifyRequest): boolean {
  return (
    request.routeOptions.url === undefined &&
    (request.method === "GET" || request.method === "HEAD") &&
    !isBackendPath(decodedPathnameOf(request.url))
  );
}

// === Internal helpers

/**
 * The path with its escapes decoded, so `/api%2Fx` counts as below `/api`.
 * A path that cannot be decoded counts as the backend's.
 */
function decodedPathnameOf(url: string): string {
  const end = url.search(/[?#]/);
  const pathname = end === -1 ? url : url.slice(0, end);
  try {
    return decodeURIComponent(pathname);
  } catch {
    return BACKEND_PATH_PREFIXES[0];
  }
}
