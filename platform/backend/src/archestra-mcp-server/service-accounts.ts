import {
  TOOL_CREATE_SERVICE_ACCOUNT_SHORT_NAME,
  TOOL_DELETE_SERVICE_ACCOUNT_SHORT_NAME,
  TOOL_GET_SERVICE_ACCOUNT_OWNED_RESOURCES_SHORT_NAME,
  TOOL_GET_SERVICE_ACCOUNT_SHORT_NAME,
  TOOL_LIST_ROLES_SHORT_NAME,
  TOOL_LIST_SERVICE_ACCOUNTS_SHORT_NAME,
  TOOL_UPDATE_SERVICE_ACCOUNT_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import {
  createServiceAccount,
  deleteServiceAccount,
  describeServiceAccountOwnedResources,
  getServiceAccount,
  listServiceAccounts,
  updateServiceAccount,
} from "@/services/service-account";
import {
  CreateServiceAccountBodySchema,
  ServiceAccountNewOwnerIdSchema,
  type ServiceAccountResponse,
  UpdateServiceAccountBodySchema,
  UuidIdSchema,
} from "@/types";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { OnBehalfOfResponseSchema } from "@/types/service-account-delegation";
import {
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import { callService, NO_CALLER_MESSAGE, toolCaller } from "./service-call";

const OnBehalfOfArgDescription =
  "Act on behalf of a person: the account's runs of these agents use the person's connections, once the person approves it, signed in as themselves. Null removes it.";
// SPDX-SnippetEnd

// === Constants ===

/**
 * What a tool tells about an account. An allowlist: the account's keys are
 * counted, never listed, and a key's value is shown once, by the page that
 * mints it.
 */
const ServiceAccountOutputSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  role: z
    .string()
    .describe("The role identifiers the account holds, comma-separated."),
  teamId: z
    .string()
    .nullable()
    .describe("The team the account acts for, if any."),
  disabled: z.boolean(),
  labels: z.array(z.object({ key: z.string(), value: z.string() })),
  keyCount: z.number().describe("How many keys the account has."),
  activeKeyCount: z
    .number()
    .describe("How many of them would pass authentication now."),
  lastUsedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  onBehalfOf: OnBehalfOfResponseSchema.extend({
    approvedAt: z.string().nullable(),
  })
    .nullable()
    .optional()
    .describe(
      "Who the account acts on behalf of, for which agents, and whether that person approved it. Left out of lists.",
    ),
  // SPDX-SnippetEnd
});

const RoleArgDescription = `The role identifier the account holds (the role field ${TOOL_LIST_ROLES_SHORT_NAME} returns), or several separated by commas. A key of the account acts with these roles, so you can assign only roles whose permissions you hold yourself.`;
const TeamArgDescription =
  "ID of a team the account acts for: the team's grants and MCP connections reach it. You must be able to manage that team's members.";
const LabelsArgSchema = z
  .array(z.object({ key: z.string(), value: z.string() }).strict())
  .optional()
  .describe("Labels as key and value pairs. They replace the current labels.");

const CreateServiceAccountToolArgsSchema = z
  .object({
    name: CreateServiceAccountBodySchema.shape.name,
    description: CreateServiceAccountBodySchema.shape.description,
    role: CreateServiceAccountBodySchema.shape.role.describe(
      RoleArgDescription,
    ),
    team_id:
      CreateServiceAccountBodySchema.shape.teamId.describe(TeamArgDescription),
    labels: LabelsArgSchema,
    on_behalf_of: CreateServiceAccountBodySchema.shape.onBehalfOf.describe(
      OnBehalfOfArgDescription,
    ),
  })
  .strict();

const UpdateServiceAccountToolArgsSchema = z
  .object({
    id: UuidIdSchema,
    name: UpdateServiceAccountBodySchema.shape.name,
    description: UpdateServiceAccountBodySchema.shape.description,
    role: UpdateServiceAccountBodySchema.shape.role.describe(
      RoleArgDescription,
    ),
    team_id: UpdateServiceAccountBodySchema.shape.teamId.describe(
      `${TeamArgDescription} Pass null to unlink.`,
    ),
    disabled: UpdateServiceAccountBodySchema.shape.disabled.describe(
      "A disabled account's keys stop authenticating until it is enabled again.",
    ),
    labels: LabelsArgSchema,
    on_behalf_of: UpdateServiceAccountBodySchema.shape.onBehalfOf.describe(
      OnBehalfOfArgDescription,
    ),
  })
  .strict();

const IdArgsSchema = z.object({ id: UuidIdSchema }).strict();

// === Exports ===

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_LIST_SERVICE_ACCOUNTS_SHORT_NAME,
    title: "List Service Accounts",
    description:
      "List the service accounts you can read: the non-human identities automations authenticate as. Each one carries its roles, team and how many keys it has. Key values are never returned.",
    schema: z.object({}).strict(),
    outputSchema: z.object({
      serviceAccounts: z.array(ServiceAccountOutputSchema),
    }),
    async handler({ context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("listing service accounts", async () =>
        structuredSuccessResult({
          serviceAccounts: (await listServiceAccounts({ caller })).map(
            serializeServiceAccount,
          ),
        }),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_GET_SERVICE_ACCOUNT_SHORT_NAME,
    title: "Get Service Account",
    description:
      "Read one service account by ID. Requires read access to that account.",
    schema: IdArgsSchema,
    outputSchema: ServiceAccountOutputSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("reading the service account", async () =>
        structuredSuccessResult(
          serializeServiceAccount(
            await getServiceAccount({ caller, id: args.id }),
          ),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_CREATE_SERVICE_ACCOUNT_SHORT_NAME,
    title: "Create Service Account",
    description:
      "Create a service account with a role. It has no key yet: a person creates one on the account's page, where the value is shown once.",
    schema: CreateServiceAccountToolArgsSchema,
    outputSchema: ServiceAccountOutputSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      const { team_id: teamId, on_behalf_of: onBehalfOf, ...rest } = args;
      return callService("creating the service account", async () =>
        structuredSuccessResult(
          serializeServiceAccount(
            await createServiceAccount({
              caller,
              input: { ...rest, teamId, onBehalfOf },
            }),
          ),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_SERVICE_ACCOUNT_SHORT_NAME,
    title: "Update Service Account",
    description:
      "Change a service account's name, description, roles, team, labels, who it acts on behalf of, or disable it. Fields left out stay as they are. Requires update access to that account.",
    schema: UpdateServiceAccountToolArgsSchema,
    outputSchema: ServiceAccountOutputSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      const { id, team_id: teamId, on_behalf_of: onBehalfOf, ...rest } = args;
      return callService("updating the service account", async () =>
        structuredSuccessResult(
          serializeServiceAccount(
            await updateServiceAccount({
              caller,
              id,
              // A team or delegation left out is left alone; null clears it.
              input: {
                ...rest,
                ...("team_id" in args ? { teamId } : {}),
                ...("on_behalf_of" in args ? { onBehalfOf } : {}),
              },
            }),
          ),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_GET_SERVICE_ACCOUNT_OWNED_RESOURCES_SHORT_NAME,
    title: "Get Service Account Owned Resources",
    description: `What deleting a service account does to what it made, before ${TOOL_DELETE_SERVICE_ACCOUNT_SHORT_NAME} deletes it: what it created and the projects it owns, which move to the new owner, and how much is deleted with it. Requires read access to that account.`,
    schema: IdArgsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("reading what the service account owns", async () =>
        structuredSuccessResult(
          await describeServiceAccountOwnedResources({ caller, id: args.id }),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_DELETE_SERVICE_ACCOUNT_SHORT_NAME,
    title: "Delete Service Account",
    description: `Delete a service account. Every key of the account stops working at once. Check what it owns with ${TOOL_GET_SERVICE_ACCOUNT_OWNED_RESOURCES_SHORT_NAME} first: what it created and the projects it owns move to new_owner_id. With new_owner_id left out, the organization's configured new owner takes over, else you. Requires delete access to that account.`,
    schema: z
      .object({
        id: UuidIdSchema,
        new_owner_id: ServiceAccountNewOwnerIdSchema,
      })
      .strict(),
    outputSchema: z.object({ success: z.literal(true), id: z.string() }),
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("deleting the service account", async () => {
        await deleteServiceAccount({
          caller,
          id: args.id,
          newOwnerId: args.new_owner_id,
        });
        return structuredSuccessResult({ success: true as const, id: args.id });
      });
    },
  }),
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;

// === Internal helpers ===

function serializeServiceAccount(
  account: ServiceAccountResponse & {
    onBehalfOf?: z.infer<typeof OnBehalfOfResponseSchema> | null;
  },
) {
  return {
    ...("onBehalfOf" in account
      ? {
          onBehalfOf: account.onBehalfOf
            ? {
                ...account.onBehalfOf,
                approvedAt: account.onBehalfOf.approvedAt
                  ? new Date(account.onBehalfOf.approvedAt).toISOString()
                  : null,
              }
            : null,
        }
      : {}),
    id: account.id,
    name: account.name,
    description: account.description,
    role: account.role,
    teamId: account.teamId,
    disabled: account.disabled,
    labels: account.labels.map(({ key, value }) => ({ key, value })),
    keyCount: account.tokenCount,
    activeKeyCount: account.activeTokenCount,
    lastUsedAt: account.lastUsedAt
      ? new Date(account.lastUsedAt).toISOString()
      : null,
    createdAt: new Date(account.createdAt).toISOString(),
    updatedAt: new Date(account.updatedAt).toISOString(),
  };
}
