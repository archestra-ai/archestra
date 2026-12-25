import { CREDENTIAL_ALLOWED_HOST_PATTERN } from "@archestra/shared";
import {
  createInsertSchema,
  createSelectSchema,
  createUpdateSchema,
} from "drizzle-zod";
import { z } from "zod";
import { schema } from "@/database/schema";
import { LabelWithDetailsSchema } from "./label";

export const CredentialKindSchema = z.enum([
  "secret",
  "github_app",
  "github_app_user",
  "gitlab_token",
  "ssh_key",
]);
export type CredentialKind = z.infer<typeof CredentialKindSchema>;

/**
 * HTTPS hosts a credential may be sent to: lowercase DNS names, or `*.`
 * followed by one, which matches any name under it.
 */
export const CredentialAllowedHostsSchema = z
  .array(
    z
      .string()
      .trim()
      .toLowerCase()
      .max(253)
      // Not `.regex`: the pattern would reach the built-in tools' schemas, and
      // a repeated group there ends a model's turn with no reply.
      .refine((host) => CREDENTIAL_ALLOWED_HOST_PATTERN.test(host), {
        message:
          "Enter a host name such as api.example.com or *.example.com, without a scheme, port or path",
      }),
  )
  .max(50)
  .transform((hosts) => [...new Set(hosts)]);

const ConnectionKeySchema = z
  .string()
  .min(1)
  .max(128)
  .regex(
    /^[a-z][a-z0-9._-]*$/,
    "Credential identifiers start with a letter and use lowercase letters, numbers, dots, dashes, or underscores",
  );

export const SelectRuntimeCredentialDefinitionSchema = createSelectSchema(
  schema.runtimeCredentialDefinitionsTable,
  { kind: CredentialKindSchema, allowedHosts: z.array(z.string()) },
);

export const InsertRuntimeCredentialDefinitionSchema = createInsertSchema(
  schema.runtimeCredentialDefinitionsTable,
  {
    key: ConnectionKeySchema,
    kind: CredentialKindSchema.optional(),
    allowedHosts: CredentialAllowedHostsSchema.optional(),
    name: (field) => field.trim().min(1).max(120),
    description: (field) => field.trim().max(1_000),
    icon: (field) => field.max(700_000),
  },
)
  .omit({
    id: true,
    organizationId: true,
    createdBy: true,
    createdByServiceAccountId: true,
    createdAt: true,
    updatedAt: true,
  })
  .extend({ labels: z.array(LabelWithDetailsSchema).optional() })
  .refine(
    (definition) =>
      (definition.allowPersonal ?? true) !==
      (definition.allowOrganization ?? false),
    {
      message: "Choose either personal connections or organization connections",
      path: ["allowPersonal"],
    },
  );

export const UpdateRuntimeCredentialDefinitionSchema = createUpdateSchema(
  schema.runtimeCredentialDefinitionsTable,
  {
    description: (field) => field.trim().max(1_000),
    icon: (field) => field.max(700_000),
    allowedHosts: CredentialAllowedHostsSchema,
  },
)
  .pick({
    name: true,
    allowedHosts: true,
    githubUrl: true,
    gitlabUrl: true,
    appId: true,
    installationId: true,
    githubClientId: true,
    githubAppCredentialKey: true,
    description: true,
    icon: true,
  })
  .extend({ labels: z.array(LabelWithDetailsSchema) })
  .partial();

/** A credential definition as create and update return it. */
export const RuntimeCredentialDefinitionWithLabelsSchema =
  SelectRuntimeCredentialDefinitionSchema.extend({
    labels: z.array(LabelWithDetailsSchema),
  });

export const RuntimeCredentialDefinitionViewSchema = z.object({
  id: z.string().uuid(),
  kind: CredentialKindSchema,
  githubUrl: z.string().nullable(),
  gitlabUrl: z.string().nullable(),
  allowedHosts: z.array(z.string()),
  appId: z.string().nullable(),
  installationId: z.string().nullable(),
  githubClientId: z.string().nullable(),
  githubAppCredentialKey: z.string().nullable(),
  key: ConnectionKeySchema,
  name: z.string(),
  description: z.string(),
  icon: z.string().nullable(),
  builtIn: z.boolean(),
  allowPersonal: z.boolean(),
  allowOrganization: z.boolean(),
  personalConfigured: z.boolean(),
  organizationConfigured: z.boolean(),
  labels: z.array(LabelWithDetailsSchema),
});

export const RuntimeCredentialUsageSchema = z.object({
  resources: z.array(
    z.object({
      id: z.string().uuid(),
      name: z.string(),
      kind: z.enum(["mcp", "skill", "plugin", "knowledge", "copilot"]),
    }),
  ),
  agents: z.array(
    z.object({
      id: z.string().uuid(),
      name: z.string(),
    }),
  ),
});

export type RuntimeCredentialDefinition = z.infer<
  typeof SelectRuntimeCredentialDefinitionSchema
>;
export type InsertRuntimeCredentialDefinition = z.infer<
  typeof InsertRuntimeCredentialDefinitionSchema
>;
export type UpdateRuntimeCredentialDefinition = z.infer<
  typeof UpdateRuntimeCredentialDefinitionSchema
>;
export type RuntimeCredentialDefinitionView = z.infer<
  typeof RuntimeCredentialDefinitionViewSchema
>;
export type RuntimeCredentialUsage = z.infer<
  typeof RuntimeCredentialUsageSchema
>;
