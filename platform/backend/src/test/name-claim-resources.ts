import type { RESOURCE_NAME_RULES, SupportedProvider } from "@archestra/shared";
import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import db from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { providerKeyNameClaimScope } from "@/models/_shared/name-claim";
import BlobProviderModel from "@/models/blob-provider";
import EnvironmentModel from "@/models/environment";
import LlmProviderApiKeyModel from "@/models/llm-provider-api-key";
import ManagedOauthClientModel from "@/models/managed-oauth-client";
import OrganizationRoleModel from "@/models/organization-role";
import RuntimeCredentialDefinitionModel from "@/models/runtime-credential-definition";
import ServiceAccountModel from "@/models/service-account";
import TeamModel from "@/models/team";
import blobProviderRoutes from "@/routes/blob-provider/blob-provider.routes";
import llmProviderApiKeyRoutes from "@/routes/llm-provider-api-keys";
import oauthClientRoutes from "@/routes/oauth-client/oauth-client.routes";
import runtimeCredentialRoutes from "@/routes/runtime-credential/runtime-credential.routes";
import serviceAccountRoutes from "@/routes/service-account";
import teamRoutes from "@/routes/team";
import {
  createEnvironment,
  updateEnvironment,
} from "@/services/environments/environment";
import { ApiError, type User } from "@/types";

/**
 * The resources whose names people type, each with the real create and update
 * it is saved through. One list for the tests of name claims: the PGlite
 * tests of every behaviour, and the real PostgreSQL test of simultaneous
 * saves, which PGlite's single connection cannot produce.
 */

/** Who saves, and through which server. Read at each call: tests replace it. */
export interface NamedResourceContext {
  app: FastifyInstanceWithZod;
  user: User;
  organizationId: string;
  /** A provider and Base URL whose key check the test can answer. */
  providerKey: { provider: SupportedProvider; baseUrl: string };
}

/** What a save answered: the row on success, the error sentence otherwise. */
export interface Answer {
  status: number;
  message: string | undefined;
  // oxlint-disable-next-line typescript/no-explicit-any -- response bodies of eight resources
  body: any;
}

/** A stored row, addressed the way its update route addresses it. */
export interface Stored {
  id: string;
  /** Credentials are addressed by their storage key. */
  key?: string;
}

export interface NamedResource {
  kind: keyof typeof RESOURCE_NAME_RULES | "providerKey";
  table: string;
  /** Driven through its service: what comes back is a row, not a response. */
  viaService?: true;
  /** What a save of a name another row holds is answered with. */
  lost: {
    status: number;
    message: (storedName: string, requestedName?: string) => string;
  };
  /** The part of the scope of uniqueness that is in the digest. */
  hashedScope: () => string[];
  create: (name: string, extra?: Record<string, unknown>) => Promise<Answer>;
  rename: (row: Stored, name: string) => Promise<Answer>;
  /** Save another field, optionally sending a name with it. */
  saveOtherField: (row: Stored, name?: string) => Promise<Answer>;
  /** A row as a system flow or an earlier release writes it: with no claim. */
  insertWithoutClaim: (name: string) => Promise<Stored>;
  /** The model writes the route ends in, to place another save before them. */
  // oxlint-disable-next-line typescript/no-explicit-any -- models of eight resources
  model: any;
}

/** The routes of the resources that are saved through a route. */
export async function namedResourceRoutes(): Promise<FastifyPluginAsyncZod[]> {
  // oxlint-disable-next-line no-restricted-imports -- custom roles are one of the eight named resources, and their routes are enterprise-licensed
  const { default: customRoleRoutes } = await import("@/routes/custom-role.ee");
  return [
    customRoleRoutes,
    teamRoutes,
    serviceAccountRoutes,
    oauthClientRoutes,
    runtimeCredentialRoutes,
    blobProviderRoutes,
    llmProviderApiKeyRoutes,
  ];
}

export function namedResources(
  context: () => NamedResourceContext,
): NamedResource[] {
  async function request(
    method: "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    payload?: Record<string, unknown>,
  ): Promise<Answer> {
    const response = await context().app.inject({ method, url, payload });
    const body = response.body ? response.json() : undefined;
    return {
      status: response.statusCode,
      message: body?.error?.message,
      body,
    };
  }

  /** A service call, answered like a route would answer it. */
  async function answered<T>(call: () => Promise<T>): Promise<Answer> {
    try {
      return { status: 200, message: undefined, body: await call() };
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      return {
        status: error.statusCode,
        message: error.message,
        body: undefined,
      };
    }
  }

  return [
    {
      kind: "role",
      table: "organization_role",
      lost: { status: 400, message: () => "That role name is already taken" },
      hashedScope: () => [],
      create: (name, extra) =>
        request("POST", "/api/roles", {
          name,
          permission: { agent: ["read"] },
          ...extra,
        }),
      rename: (row, name) => request("PUT", `/api/roles/${row.id}`, { name }),
      saveOtherField: (row, name) =>
        request("PUT", `/api/roles/${row.id}`, {
          description: "Edited",
          ...(name === undefined ? {} : { name }),
        }),
      insertWithoutClaim: (name) =>
        OrganizationRoleModel.create({
          organizationId: context().organizationId,
          role: `legacy_${crypto.randomUUID().slice(0, 8)}`,
          name,
          permission: { agent: ["read"] },
        }),
      model: OrganizationRoleModel,
    },
    {
      kind: "team",
      table: "team",
      lost: {
        status: 409,
        message: (stored) => `A team named "${stored}" already exists`,
      },
      hashedScope: () => [],
      create: (name, extra) =>
        request("POST", "/api/teams", { name, ...extra }),
      rename: (row, name) => request("PUT", `/api/teams/${row.id}`, { name }),
      saveOtherField: (row, name) =>
        request("PUT", `/api/teams/${row.id}`, {
          description: "Edited",
          ...(name === undefined ? {} : { name }),
        }),
      insertWithoutClaim: (name) =>
        TeamModel.create({
          name,
          organizationId: context().organizationId,
          createdBy: context().user.id,
        }),
      model: TeamModel,
    },
    {
      kind: "serviceAccount",
      table: "service_accounts",
      lost: {
        status: 409,
        message: (stored) =>
          `A service account named "${stored}" already exists`,
      },
      hashedScope: () => [],
      create: (name, extra) =>
        request("POST", "/api/service-accounts", {
          name,
          role: "member",
          ...extra,
        }),
      rename: (row, name) =>
        request("PATCH", `/api/service-accounts/${row.id}`, { name }),
      saveOtherField: (row, name) =>
        request("PATCH", `/api/service-accounts/${row.id}`, {
          description: "Edited",
          ...(name === undefined ? {} : { name }),
        }),
      insertWithoutClaim: (name) =>
        ServiceAccountModel.create({
          organizationId: context().organizationId,
          name,
          role: "member",
          createdBy: null,
        }),
      model: ServiceAccountModel,
    },
    {
      kind: "oauthClient",
      table: "oauth_client",
      lost: {
        status: 409,
        message: (stored) => `An OAuth client named "${stored}" already exists`,
      },
      hashedScope: () => [],
      create: (name, extra) =>
        request("POST", "/api/oauth-clients", {
          name,
          ...OAUTH_CLIENT,
          ...extra,
        }),
      rename: (row, name) =>
        request("PUT", `/api/oauth-clients/${row.id}`, {
          name,
          ...OAUTH_CLIENT,
        }),
      // An OAuth client's update always sends its name.
      saveOtherField: async (row, name) =>
        request("PUT", `/api/oauth-clients/${row.id}`, {
          name:
            name ??
            (
              await storedRow(
                { kind: "oauthClient", table: "oauth_client" },
                row.id,
              )
            ).name,
          ...OAUTH_CLIENT,
          icon: "🤖",
        }),
      insertWithoutClaim: async (name) =>
        (
          await ManagedOauthClientModel.create({
            organizationId: context().organizationId,
            name,
            authorId: context().user.id,
            ...OAUTH_CLIENT,
            scopes: [...OAUTH_CLIENT.scopes],
            redirectUris: [...OAUTH_CLIENT.redirectUris],
          })
        ).oauthClient,
      model: ManagedOauthClientModel,
    },
    {
      kind: "environment",
      table: "environments",
      viaService: true,
      lost: {
        status: 409,
        message: () => "An environment with this name already exists.",
      },
      hashedScope: () => [],
      create: (name) =>
        answered(() =>
          createEnvironment({
            organizationId: context().organizationId,
            userId: context().user.id,
            data: { name },
          }),
        ),
      rename: (row, name) =>
        answered(() =>
          updateEnvironment({
            id: row.id,
            organizationId: context().organizationId,
            data: { name },
          }),
        ),
      saveOtherField: (row, name) =>
        answered(() =>
          updateEnvironment({
            id: row.id,
            organizationId: context().organizationId,
            data: { description: "Edited", name },
          }),
        ),
      insertWithoutClaim: (name) =>
        EnvironmentModel.create({
          organizationId: context().organizationId,
          name,
        }),
      model: EnvironmentModel,
    },
    {
      kind: "credential",
      table: "credential_definitions",
      lost: {
        status: 409,
        message: (stored, requested = stored) =>
          `A credential named "${requested.trim()}" already exists`,
      },
      hashedScope: () => [],
      create: (name, extra) =>
        request("POST", "/api/credentials", {
          name,
          kind: "secret",
          allowPersonal: true,
          allowOrganization: false,
          ...extra,
        }),
      rename: (row, name) =>
        request("PATCH", `/api/credentials/${row.key}`, { name }),
      saveOtherField: (row, name) =>
        request("PATCH", `/api/credentials/${row.key}`, {
          description: "Edited",
          ...(name === undefined ? {} : { name }),
        }),
      insertWithoutClaim: (name) =>
        RuntimeCredentialDefinitionModel.create({
          organizationId: context().organizationId,
          createdBy: context().user.id,
          definition: {
            key: `legacy-${crypto.randomUUID().slice(0, 8)}`,
            name,
            description: "",
            icon: null,
          },
        }),
      model: RuntimeCredentialDefinitionModel,
    },
    {
      kind: "blobProvider",
      table: "blob_providers",
      lost: {
        status: 409,
        message: (stored) => `A blob provider named "${stored}" already exists`,
      },
      hashedScope: () => [],
      create: (name, extra) =>
        request("POST", "/api/blob-providers", {
          name,
          config: BLOB_CONFIG,
          skipConnectionTest: true,
          ...extra,
        }),
      rename: (row, name) =>
        request("PUT", `/api/blob-providers/${row.id}`, {
          name,
          skipConnectionTest: true,
        }),
      saveOtherField: (row, name) =>
        request("PUT", `/api/blob-providers/${row.id}`, {
          config: { ...BLOB_CONFIG, keyPrefix: "edited" },
          skipConnectionTest: true,
          ...(name === undefined ? {} : { name }),
        }),
      insertWithoutClaim: (name) =>
        BlobProviderModel.create({
          organizationId: context().organizationId,
          name,
          config: STORED_BLOB_CONFIG,
          secretId: null,
        }),
      model: BlobProviderModel,
    },
    {
      kind: "providerKey",
      table: "chat_api_keys",
      lost: {
        status: 409,
        message: (stored) =>
          `A key named "${stored}" already exists for this provider and Base URL. Give this key a different name.`,
      },
      hashedScope: () =>
        providerKeyNameClaimScope({
          provider: context().providerKey.provider,
          userId: null,
          baseUrl: context().providerKey.baseUrl,
        }),
      create: (name, extra) =>
        request("POST", "/api/llm-provider-api-keys", {
          name,
          provider: context().providerKey.provider,
          apiKey: "sk-test",
          baseUrl: context().providerKey.baseUrl,
          shared: true,
          ...extra,
        }),
      rename: (row, name) =>
        request("PATCH", `/api/llm-provider-api-keys/${row.id}`, { name }),
      saveOtherField: (row, name) =>
        request("PATCH", `/api/llm-provider-api-keys/${row.id}`, {
          isPrimary: true,
          ...(name === undefined ? {} : { name }),
        }),
      insertWithoutClaim: (name) =>
        LlmProviderApiKeyModel.create(
          {
            organizationId: context().organizationId,
            name,
            provider: context().providerKey.provider,
            baseUrl: context().providerKey.baseUrl,
            scope: "org",
            userId: null,
          },
          { publishToOrganization: true },
        ),
      model: LlmProviderApiKeyModel,
    },
  ];
}

/** A row's name and its active claim in `resource_name_claims`, as stored. */
export async function storedRow(
  resource: Pick<NamedResource, "kind" | "table">,
  id: string,
): Promise<{
  name: string;
  nameKey: string | null;
}> {
  const result = await db.execute(
    sql`SELECT t.name, c.name_key AS "nameKey"
        FROM ${sql.raw(`"${resource.table}"`)} t
        LEFT JOIN "resource_name_claims" c
          ON c.resource_kind = ${resource.kind} AND c.resource_id = ${id}
        WHERE t.id::text = ${id}`,
  );
  return result.rows[0] as never;
}

// === Internal helpers

const BLOB_CONFIG = {
  type: "s3",
  bucket: "finops",
  region: "us-east-1",
  keyPrefix: "archestra",
  authMethod: "default_chain",
} as const;
/** The same settings as a row stores them. */
const STORED_BLOB_CONFIG = {
  ...BLOB_CONFIG,
  endpoint: null,
  forcePathStyle: false,
  roleArn: null,
  externalId: null,
};
const OAUTH_CLIENT = {
  scopes: ["mcp"],
  grantType: "authorization_code",
  redirectUris: ["https://app.example.test/callback"],
} as const;
