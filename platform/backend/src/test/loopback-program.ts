import { createHash, randomBytes } from "node:crypto";

/**
 * Plays the `archestra` program's side of the loopback sign-in in tests
 * (`services/loopback-sign-in.ts`): the redirect fields of a start, the
 * authorization code the browser would bring to the loopback address, and
 * the body of the token exchange.
 */
export function loopbackProgram(port = 43_123) {
  const codeVerifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const startFields = {
    redirectUri,
    codeChallenge: createHash("sha256")
      .update(codeVerifier)
      .digest("base64url"),
    state,
  };
  return {
    codeVerifier,
    startFields,
    /**
     * What the browser brings to the loopback address from `redirectTo`:
     * the code, or the error. Checks the address and the state.
     */
    callback(redirectTo: string): { code?: string; error?: string } {
      const url = new URL(redirectTo);
      if (`${url.origin}${url.pathname}` !== redirectUri) {
        throw new Error(`redirect to another address: ${redirectTo}`);
      }
      if (url.searchParams.get("state") !== state) {
        throw new Error("redirect with another state");
      }
      return {
        code: url.searchParams.get("code") ?? undefined,
        error: url.searchParams.get("error") ?? undefined,
      };
    },
    /** The token body for the code in `redirectTo`. */
    tokenBody(redirectTo: string, exchangeKey: string) {
      const { code } = this.callback(redirectTo);
      if (!code) throw new Error(`no code in ${redirectTo}`);
      return { code, codeVerifier, exchangeKey };
    },
  };
}

export type LoopbackProgram = ReturnType<typeof loopbackProgram>;
