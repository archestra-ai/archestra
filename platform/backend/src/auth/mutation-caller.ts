import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Who is behind the current write, for the IaC lock
 * (`auth/iac-managed-lock.ts`).
 *
 * - `service_account`: a service account signed in, the identity
 *   infrastructure as code (Terraform, Crossplane) uses.
 * - `interactive`: anyone else — a browser session, a personal API key, or a
 *   model calling a built-in tool on someone's behalf.
 *
 * The auth plugin binds one per REST request (interactive unless a service
 * account signed in) and the built-in tool dispatcher one per tool call.
 * Internal work outside both (startup seeding, background jobs, Git sync) has
 * no caller and is not subject to the lock.
 */
export type MutationCaller = "service_account" | "interactive";

type RestAuthMethod = "session" | "api_key" | "service_account" | "oauth";

class MutationCallerScope {
  private storage = new AsyncLocalStorage<{ caller: MutationCaller }>();

  /**
   * Open a REST request's slot, before authentication runs. It starts
   * interactive, so a request authentication never classifies (a public or
   * self-authenticating route) is held to the lock rather than let through.
   * Always rebinds, so a request on a keep-alive connection never inherits the
   * caller of the one before it.
   */
  openRequest(): void {
    this.storage.enterWith({ caller: "interactive" });
  }

  /**
   * Record the request's caller once authentication has run: only a service
   * account's sign-in lifts the lock. Hooks resume in their own async
   * context, so the slot opened in `onRequest` is filled in place rather than
   * rebound.
   */
  setRequestCaller(authMethod: RestAuthMethod | undefined): void {
    const slot = this.storage.getStore();
    if (!slot) return;
    slot.caller =
      authMethod === "service_account" ? "service_account" : "interactive";
  }

  /** Run a built-in tool call as `caller`. */
  run<T>(caller: MutationCaller, fn: () => T): T {
    return this.storage.run({ caller }, fn);
  }

  /**
   * Run writes a permitted change makes to other objects (an environment's
   * dependents moving when it is deleted) as internal work: the lock is
   * decided once, on the object the caller asked to change.
   */
  asSideEffect<T>(fn: () => T): T {
    return this.storage.exit(fn);
  }

  /** The current write's caller, or null for internal work. */
  current(): MutationCaller | null {
    return this.storage.getStore()?.caller ?? null;
  }
}

export const mutationCaller = new MutationCallerScope();

/**
 * A built-in tool call is a service account's only when the gateway token's
 * principal is a service account (its own token, or an OAuth client backed by
 * one) with no person behind it. Chat, personal tokens, browser-session MCP
 * and calls with no token are interactive.
 */
export function mutationCallerForToolCall(
  // The fields of the gateway's TokenAuthContext this reads; named here so the
  // auth layer does not depend on the MCP client.
  tokenAuth:
    | {
        serviceAccountId?: string;
        userId?: string;
        isUserToken?: boolean;
        isSessionAuth?: boolean;
      }
    | undefined,
): MutationCaller {
  return tokenAuth?.serviceAccountId &&
    !tokenAuth.userId &&
    !tokenAuth.isUserToken &&
    !tokenAuth.isSessionAuth
    ? "service_account"
    : "interactive";
}
