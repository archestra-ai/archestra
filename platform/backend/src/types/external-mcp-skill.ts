import { ResourceVisibilityScopeSchema } from "@archestra/shared";
import { z } from "zod";
import { McpSkillResourceSchema } from "./mcp-skill";

const ExternalMcpSkillCatalogItemSchema = z.object({
  source: z.literal("external_mcp"),
  id: z.string().uuid(),
  catalogId: z.string().uuid(),
  mcpServerId: z.string().uuid(),
  scope: ResourceVisibilityScopeSchema,
  serverName: z.string(),
  icon: z.string().nullable(),
  name: z.string(),
  description: z.string(),
  uri: z.string(),
  resources: z.array(McpSkillResourceSchema).nullable(),
  /**
   * Tools of the skill's own MCP server its instructions call, by the names
   * the server gives them. An agent that cannot call all of them is not
   * offered the skill.
   */
  requiredTools: z.array(z.string()),
});

/** The Skills page row: the catalog item plus its activation usage summary. */
export const ExternalMcpSkillListItemSchema =
  ExternalMcpSkillCatalogItemSchema.extend({
    usageCount: z.number().int().nonnegative(),
    usageUserCount: z.number().int().nonnegative(),
    lastUsedAt: z.date().nullable(),
  });

export const ExternalMcpSkillDetailSchema =
  ExternalMcpSkillListItemSchema.extend({
    content: z.string(),
    /** `sha256:` digest of the SKILL.md as read now: the skill's version. */
    manifestDigest: z.string(),
    files: z.array(
      z.object({
        path: z.string(),
        content: z.string(),
        encoding: z.enum(["utf8", "base64"]),
        kind: z.enum(["script", "reference", "asset"]),
      }),
    ),
  });

/** Activation and count paths read only the catalog fields, never usage. */
export type ExternalMcpSkillCatalogItem = z.infer<
  typeof ExternalMcpSkillCatalogItemSchema
>;
export type ExternalMcpSkillListItem = z.infer<
  typeof ExternalMcpSkillListItemSchema
>;
export type ExternalMcpSkillDetail = z.infer<
  typeof ExternalMcpSkillDetailSchema
>;
