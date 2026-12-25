// Resolves a request against the mock handler chain directly, without any
// network interception. The integration tests' dev server answers its mock
// backend endpoints through this module (tests-integration/
// mock-backend-plugin.ts); the browser runs the same handlers in MSW's
// service worker.

import type { DefaultBodyType, HttpHandler, StrictRequest } from "msw";
import { handlers } from "./handlers";

declare global {
  // eslint-disable-next-line no-var
  var __archestraMswOverrideHandlers: HttpHandler[] | undefined;
}

export function addOverrideHandler(handler: HttpHandler): void {
  // Unshift, not push: a later override of the same method+url must win, which
  // mirrors how `worker.use()` prepends on the browser side.
  overrideHandlers().unshift(handler);
}

export function clearOverrideHandlers(): void {
  globalThis.__archestraMswOverrideHandlers = [];
}

/**
 * Run `request` through the override chain and then the base handlers.
 * Returns `null` when nothing matched, which the caller reports as a coverage
 * gap rather than quietly proxying to a real backend.
 */
export async function resolveMockResponse(
  request: Request,
): Promise<Response | null> {
  // Handlers are registered under bare paths, which MSW only resolves against
  // `location.href` — absent outside the browser. Without an explicit base the
  // pattern stays relative and never matches this absolute request URL.
  const resolutionContext = { baseUrl: new URL(request.url).origin };

  for (const handler of [...overrideHandlers(), ...handlers]) {
    // A fresh clone per handler: a resolver that reads the body would
    // otherwise leave it consumed for every handler after it.
    const result = await handler.run({
      request: request.clone() as StrictRequest<DefaultBodyType>,
      requestId: crypto.randomUUID(),
      resolutionContext,
    });
    // `run()` returns null for a non-match and for a spent `once` handler.
    if (result?.response) return result.response;
  }
  return null;
}

/** Per-test override handlers, most recently registered first. */
function overrideHandlers(): HttpHandler[] {
  globalThis.__archestraMswOverrideHandlers ??= [];
  return globalThis.__archestraMswOverrideHandlers;
}
