// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { randomUUID } from "node:crypto";
import { WORKLOAD_AUTHORIZATION_GRANT } from "@archestra/shared";
import { SignJWT } from "jose";
import config from "@/config";
import { WORKLOAD_GRANT_ISSUER_PATH } from "@/routes/route-paths";
import { spiffeIssuer } from "@/services/identity-providers/enterprise-managed/spiffe-issuer";

/** How long a grant lives: long enough to present once, and no longer. */
const GRANT_LIFETIME_SECONDS = 5 * 60;
const MAX_NICKNAME_LENGTH = 64;
/** `sub` when no agent is calling, as when a server's tools are listed. */
const PLATFORM_SUBJECT = "platform";

/**
 * Archestra as a Workload Identity Provider: the issuer of its agents'
 * Workload Authorization Grants (draft-carleton-workload-authz-grant).
 *
 * Each organization has its own issuer identifier, so an authorization server
 * that trusts one organization's agents trusts no other's. The grants are
 * signed with the key set that signs agents' JWT-SVIDs; a verifier tells the
 * two apart by issuer and by the `typ` header.
 */
class WorkloadGrantIssuer {
  /** The issuer identifier of one organization's agents, `iss` in its grants. */
  issuerFor(organizationId: string): string {
    return `${config.frontendBaseUrl}${WORKLOAD_GRANT_ISSUER_PATH}/${encodeURIComponent(organizationId)}`;
  }

  /**
   * A grant for one agent, addressed to one authorization server. `sub` is
   * the agent's id, which never changes; its name goes in `nickname`, for
   * people to read and for nothing else.
   */
  async mint(params: {
    organizationId: string;
    agent: { id: string; name: string } | null;
    /** The authorization server's issuer identifier. */
    audience: string;
    scopes: string[];
  }): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return spiffeIssuer.sign(
      new SignJWT({
        ...(params.scopes.length > 0 ? { scope: params.scopes.join(" ") } : {}),
        ...(params.agent
          ? { nickname: params.agent.name.slice(0, MAX_NICKNAME_LENGTH) }
          : {}),
      })
        .setIssuer(this.issuerFor(params.organizationId))
        .setSubject(params.agent?.id ?? PLATFORM_SUBJECT)
        .setAudience(params.audience)
        .setIssuedAt(now)
        .setExpirationTime(now + GRANT_LIFETIME_SECONDS)
        .setJti(randomUUID()),
      WORKLOAD_AUTHORIZATION_GRANT.JwtType,
    );
  }

  /**
   * What a verifier that knows only the issuer reads to find its keys, as
   * both OIDC discovery and RFC 8414 metadata.
   */
  metadata(organizationId: string): { issuer: string; jwks_uri: string } {
    const issuer = this.issuerFor(organizationId);
    return { issuer, jwks_uri: `${issuer}/keys` };
  }

  /** The key set that verifies every organization's grants. */
  async jwks() {
    return spiffeIssuer.jwks();
  }
}

export const workloadGrantIssuer = new WorkloadGrantIssuer();
