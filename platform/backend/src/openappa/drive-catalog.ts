// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

import { GOOGLE_DRIVE_MCP_URL, parseFullToolName } from "@archestra/shared";
import { z } from "zod";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import ToolModel from "@/models/tool";
import { ApiError } from "@/types";
import {
  DRIVE_ACCOUNT,
  DRIVE_READERS,
  WORKSPACE_BATTERY,
} from "./battery-target";
import { openappaDeclarations } from "./declarations";
import { parsePolicyToml, toolEntries } from "./policy-text";

export const DRIVE_SCOPES = [
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/drive.file",
];

/** Reject a new or renamed tool before it can fall through to a wildcard rule. */
export async function requireDriveCatalog(
  organizationId: string,
  catalogId: string,
) {
  const catalog = await InternalMcpCatalogModel.findById(catalogId, {
    expandSecrets: false,
  });
  const oauth = catalog?.oauthConfig;
  if (
    !catalog ||
    catalog.organizationId !== organizationId ||
    catalog.serverType !== "remote" ||
    catalog.serverUrl !== GOOGLE_DRIVE_MCP_URL ||
    catalog.enterpriseManagedConfig ||
    catalog.awsIamConfig ||
    catalog.workloadGrantConfig ||
    !oauth?.client_id ||
    oauth.server_url !== GOOGLE_DRIVE_MCP_URL ||
    oauth.auth_server_url !== "https://accounts.google.com" ||
    oauth.requires_proxy ||
    oauth.grant_type === "client_credentials" ||
    (oauth.authorization_endpoint &&
      oauth.authorization_endpoint !==
        "https://accounts.google.com/o/oauth2/v2/auth") ||
    (oauth.token_endpoint &&
      oauth.token_endpoint !== "https://oauth2.googleapis.com/token")
  )
    throw new ApiError(
      400,
      "Use the official Google Drive MCP catalog with a Google OAuth client for this organization.",
    );

  const { tools, rules } = await (contract ??= driveContract());
  const synced = await ToolModel.findSyncedByCatalogId(catalogId);
  const remaining = new Set(tools);
  const prefixes = new Set<string>();
  for (const tool of synced) {
    const { serverName, toolName } = parseFullToolName(tool.name);
    const rule = rules.get(toolName);
    if (
      !serverName ||
      tool.clonedPendingDiscovery ||
      tool.rawName !== toolName ||
      !remaining.delete(toolName) ||
      (rule && !compatibleSchema(rule, tool.parameters))
    ) {
      throw new ApiError(
        400,
        `The synced tool ${tool.name} does not match the Google Drive battery. Sync the catalog and check its tools.`,
      );
    }
    prefixes.add(serverName);
  }
  if (remaining.size || prefixes.size !== 1) {
    throw new ApiError(
      400,
      "Sync the full Google Drive tool list under one server name before attaching the battery.",
    );
  }
  return { rules, prefix: [...prefixes][0] };
}

// === The bundled target owns the list of open tools and their arguments. ===

let contract: ReturnType<typeof driveContract> | undefined;

const Schema = z.object({
  type: z.literal("object"),
  // Drive MCP leaves out the type of an argument that takes an object.
  properties: z.record(z.string(), z.object({ type: z.string().optional() })),
  required: z.array(z.string()).optional(),
});
const Target = z.object({
  policy: z.object({
    tool: z.array(
      z.object({
        name: z.string().startsWith(`mcp/${WORKSPACE_BATTERY}/`),
        annotator: z.enum([DRIVE_ACCOUNT, DRIVE_READERS]),
        parameters: z.record(z.string(), z.unknown()),
      }),
    ),
  }),
});

async function driveContract() {
  const batteries = await openappaDeclarations.bundledBatteries();
  const battery = batteries.find((item) => item.name === WORKSPACE_BATTERY);
  if (!battery?.multiUser)
    throw new ApiError(409, "The Google Workspace battery is unavailable.");
  const prefix = `mcp/${WORKSPACE_BATTERY}/`;
  const tools = toolEntries(battery.base).map((entry) =>
    entry.name.slice(prefix.length),
  );
  const { policy } = Target.parse(parsePolicyToml(battery.multiUser.policy));
  const rules = new Map(
    policy.tool.map(({ name, annotator, parameters }) => [
      name.slice(prefix.length),
      {
        annotator,
        schema: Schema.parse(parameters),
        args: z.fromJSONSchema(parameters),
      },
    ]),
  );
  return { tools, rules };
}

// Documentation, examples and enum descriptions can vary. Field names,
// primitive types and required arguments must agree with the battery. A write
// can have more arguments, such as ones that share the file: the policy
// refuses a call that uses them.
function compatibleSchema(
  rule: { annotator: string; schema: z.infer<typeof Schema> },
  input: unknown,
) {
  const expected = rule.schema;
  const actual = Schema.safeParse(input);
  if (!actual.success) return false;
  const { properties, required } = actual.data;
  return (
    (rule.annotator === DRIVE_READERS ||
      Object.keys(properties).length ===
        Object.keys(expected.properties).length) &&
    Object.entries(expected.properties).every(
      ([name, field]) => properties[name]?.type === field.type,
    ) &&
    (required?.length ?? 0) === (expected.required?.length ?? 0) &&
    (expected.required ?? []).every((key) => required?.includes(key))
  );
}
