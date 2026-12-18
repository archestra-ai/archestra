// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { z } from "zod";

// RFC 6749 section 3.3 scope-token.
const ScopeListSchema = z
  .array(
    z
      .string()
      .regex(/^[\x21\x23-\x5B\x5D-\x7E]{1,256}$/, "A scope has no spaces"),
  )
  .max(50);

/**
 * Workload Authorization Grant sign-in for a remote MCP server whose
 * authorization server trusts this organization's grant issuer. Each agent
 * presents a grant naming it and gets its own access token, so the
 * authorization server decides which agents may call the server, with no
 * user and no shared secret.
 */
export const WorkloadGrantMcpAuthConfigSchema = z
  .object({
    /**
     * Scopes the grant asserts for the agent. The authorization server grants
     * what its own policy allows, which may be fewer.
     */
    scopes: ScopeListSchema.optional(),
    /**
     * Scopes sent with the token request, to ask for fewer than the grant
     * asserts. Left out, no `scope` is sent and the authorization server
     * grants from the grant's own.
     */
    accessTokenScopes: ScopeListSchema.optional(),
    /**
     * The authorization server's issuer identifier, for a server that does not
     * publish protected resource metadata naming it.
     */
    authorizationServer: z.string().trim().url().max(2048).optional(),
    /**
     * The grant's audience, for an authorization server that expects one other
     * than its issuer identifier.
     */
    audience: z.string().trim().min(1).max(2048).optional(),
    /**
     * A workload identity provider that issues the grants, in place of
     * Archestra. Archestra trades the agent's JWT-SVID for a grant there with
     * RFC 8693 token exchange, so the authorization server only has to trust
     * that provider.
     */
    workloadIdentityProvider: z
      .object({
        tokenEndpoint: z.string().trim().url().max(2048),
        /**
         * The `aud` of the JWT-SVID sent to the provider. Defaults to the
         * token endpoint's origin.
         */
        subjectTokenAudience: z.string().trim().min(1).max(2048).optional(),
      })
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.accessTokenScopes || !value.scopes) return;
    const beyond = value.accessTokenScopes.filter(
      (scope) => !value.scopes?.includes(scope),
    );
    if (beyond.length > 0)
      ctx.addIssue({
        code: "custom",
        path: ["accessTokenScopes"],
        message: `Access token scopes must be among the grant's scopes; the grant does not assert ${beyond.join(" ")}.`,
      });
  });

export type WorkloadGrantMcpAuthConfig = z.infer<
  typeof WorkloadGrantMcpAuthConfigSchema
>;
