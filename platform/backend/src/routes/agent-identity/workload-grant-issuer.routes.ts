// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  WORKLOAD_GRANT_ISSUER_METADATA_PATH,
  WORKLOAD_GRANT_ISSUER_PATH,
} from "@/routes/route-paths";
import { workloadGrantIssuer } from "@/services/workload-grant/workload-grant-issuer";
import { constructResponseSchema } from "@/types";

/**
 * The public face of an organization's issuer of Workload Authorization
 * Grants: what an authorization server reads to trust the grants its agents
 * present. Public by design, and they hold only public keys. The same key
 * set answers for every organization; the issuer in the metadata is what
 * differs.
 */
const workloadGrantIssuerRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.get(
    `${WORKLOAD_GRANT_ISSUER_PATH}/:organizationId/.well-known/openid-configuration`,
    {
      schema: {
        operationId: RouteId.GetWorkloadGrantIssuerDiscoveryDocument,
        description:
          "OIDC discovery document of an organization's issuer of Workload Authorization Grants. Point an authorization server that reads OIDC discovery here.",
        tags: ["Agent Identity"],
        params: ParamsSchema,
        response: constructResponseSchema(MetadataSchema),
      },
    },
    async (request, reply) =>
      reply
        .header("Cache-Control", CACHE_CONTROL)
        .send(workloadGrantIssuer.metadata(request.params.organizationId)),
  );

  fastify.get(
    `${WORKLOAD_GRANT_ISSUER_METADATA_PATH}/:organizationId`,
    {
      schema: {
        operationId: RouteId.GetWorkloadGrantIssuerMetadata,
        description:
          "RFC 8414 metadata of an organization's issuer of Workload Authorization Grants, at the path a client derives from the issuer identifier.",
        tags: ["Agent Identity"],
        params: ParamsSchema,
        response: constructResponseSchema(MetadataSchema),
      },
    },
    async (request, reply) =>
      reply
        .header("Cache-Control", CACHE_CONTROL)
        .send(workloadGrantIssuer.metadata(request.params.organizationId)),
  );

  fastify.get(
    `${WORKLOAD_GRANT_ISSUER_PATH}/:organizationId/keys`,
    {
      schema: {
        operationId: RouteId.GetWorkloadGrantIssuerJwks,
        description:
          "Public keys that sign agents' Workload Authorization Grants, as a JSON Web Key Set.",
        tags: ["Agent Identity"],
        params: ParamsSchema,
        response: constructResponseSchema(
          z.object({ keys: z.array(z.record(z.string(), z.unknown())) }),
        ),
      },
    },
    async (_request, reply) =>
      reply
        .header("Cache-Control", CACHE_CONTROL)
        .send(await workloadGrantIssuer.jwks()),
  );
};

export default workloadGrantIssuerRoutes;

// === Internal helpers

const CACHE_CONTROL = "public, max-age=60";

const ParamsSchema = z.object({
  organizationId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
});

const MetadataSchema = z.object({
  issuer: z.string(),
  jwks_uri: z.string(),
});
