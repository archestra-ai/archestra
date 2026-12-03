import { RouteId, TOOL_TRANSFER_OWNERSHIP_SHORT_NAME } from "@archestra/shared";
import { z } from "zod";
import { transferAgentOwnership } from "@/services/agent-ownership";
import { transferResourceOwnership } from "@/services/resource-ownership";
import { requireRoutePermissions } from "@/services/route-permissions";
import {
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import { callService, NO_CALLER_MESSAGE, toolCaller } from "./service-call";

// === Constants ===

/**
 * The kinds a person can hand to someone else, each with the route a transfer
 * of that kind stands for. The route's permission entry is checked per call.
 */
export const TRANSFER_KINDS = {
  agent: RouteId.TransferAgentOwnership,
  skill: RouteId.TransferSkillOwnership,
  plugin: RouteId.TransferPluginOwnership,
  project: RouteId.TransferProjectOwnership,
  app: RouteId.TransferAppOwnership,
  mcp_registry_entry: RouteId.TransferMcpCatalogOwnership,
  remote_agent: RouteId.TransferRemoteAgentOwnership,
} as const satisfies Record<string, RouteId>;

export type TransferKind = keyof typeof TRANSFER_KINDS;

const TransferOwnershipToolArgsSchema = z
  .object({
    kind: z
      .enum(Object.keys(TRANSFER_KINDS) as [TransferKind, ...TransferKind[]])
      .describe(
        "What to transfer. agent covers agents and MCP gateways; mcp_registry_entry is an MCP server in the private registry.",
      ),
    id: z.string().uuid().describe("The ID of the object."),
    owner_id: z
      .string()
      .min(1)
      .describe("The user ID of the member who becomes the owner."),
  })
  .strict();

// === Exports ===

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_TRANSFER_OWNERSHIP_SHORT_NAME,
    title: "Transfer Ownership",
    description:
      "Make another member the owner of an agent, MCP gateway, skill, plugin, project, app, private registry entry or remote agent. The new owner gets full access to it. Requires the right to manage the object's permissions, and the new owner must be a member of the organization.",
    schema: TransferOwnershipToolArgsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("transferring ownership", async () => {
        await requireRoutePermissions({
          ...caller,
          routeId: TRANSFER_KINDS[args.kind],
        });
        if (args.kind === "agent") {
          await transferAgentOwnership({
            ...caller,
            agentId: args.id,
            ownerId: args.owner_id,
          });
        } else {
          await transferResourceOwnership({
            ...caller,
            kind: STORED_KINDS[args.kind],
            id: args.id,
            ownerId: args.owner_id,
          });
        }
        return structuredSuccessResult({
          success: true,
          kind: args.kind,
          id: args.id,
          ownerId: args.owner_id,
        });
      });
    },
  }),
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;

// === Internal helpers ===

/** The ownership service's names for the kinds other than agents. */
const STORED_KINDS = {
  skill: "skill",
  plugin: "plugin",
  project: "project",
  app: "app",
  mcp_registry_entry: "catalog",
  remote_agent: "remoteAgent",
} as const satisfies Record<Exclude<TransferKind, "agent">, string>;
