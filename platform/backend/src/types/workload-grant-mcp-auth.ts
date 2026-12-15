// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { z } from "zod";

/**
 * Workload Authorization Grant sign-in for a remote MCP server whose
 * authorization server trusts this organization's grant issuer. Each agent
 * presents a grant Archestra signs for it and gets its own access token, so
 * the authorization server decides which agents may call the server, with no
 * user and no shared secret.
 */
export const WorkloadGrantMcpAuthConfigSchema = z.object({
  /**
   * Scopes the grant asserts for the agent. The authorization server grants
   * what its own policy allows, which may be fewer.
   */
  scopes: z
    .array(
      z
        .string()
        // RFC 6749 section 3.3 scope-token.
        .regex(/^[\x21\x23-\x5B\x5D-\x7E]{1,256}$/, "A scope has no spaces"),
    )
    .max(50)
    .optional(),
  /**
   * The authorization server's issuer identifier, for a server that does not
   * publish protected resource metadata naming it.
   */
  authorizationServer: z.string().trim().url().max(2048).optional(),
});

export type WorkloadGrantMcpAuthConfig = z.infer<
  typeof WorkloadGrantMcpAuthConfigSchema
>;
