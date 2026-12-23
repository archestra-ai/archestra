// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

import { GOOGLE_DRIVE_MCP_URL } from "@archestra/shared";
import db, { schema } from "@/database";
import ToolModel from "@/models/tool";
import { openappaActor } from "@/openappa/actor";
import type { TestFixtures } from "./fixtures";

/** The official remote catalog after tools/list, independent of the battery TOML. */
export async function syncDriveCatalog(params: {
  makeInternalMcpCatalog: TestFixtures["makeInternalMcpCatalog"];
  organizationId: string;
  server: string;
}) {
  const catalog = await params.makeInternalMcpCatalog({
    name: params.server.replaceAll("_", " "),
    organizationId: params.organizationId,
    serverType: "remote",
    serverUrl: GOOGLE_DRIVE_MCP_URL,
    oauthConfig: {
      name: "Google Drive",
      server_url: GOOGLE_DRIVE_MCP_URL,
      grant_type: "authorization_code",
      auth_server_url: "https://accounts.google.com",
      client_id: "fixture-client",
      client_secret: "fixture-secret",
      redirect_uris: ["https://example.com/oauth-callback"],
      scopes: ["openid"],
      default_scopes: [],
      supports_resource_metadata: true,
    },
  });
  const tools = await ToolModel.bulkCreateToolsIfNotExists(
    Object.entries(SCHEMAS).map(([name, schema]) => ({
      name: `${params.server}__${name}`,
      rawToolName: name,
      description: name,
      catalogId: catalog.id,
      parameters: { type: "object", ...schema },
    })),
  );
  return { catalog, tools };
}

/** The native runtime writes the session and call receipts in Postgres, outside PGlite. */
export async function seedDriveCalls(params: {
  organizationId: string;
  userId: string;
  sessionId: string;
  calls: Record<string, { tool: string; args: Record<string, unknown> }>;
}) {
  const { organizationId, userId, sessionId } = params;
  const root = openappaActor(sessionId);
  const scope = { organizationId, sessionId, callerId: `user:${userId}`, root };
  await db
    .insert(schema.openappaSessionsTable)
    .values({
      ...scope,
      actor: root,
      startDecision: { decision: "ack", protocol: 1 },
    })
    .onConflictDoNothing();
  await db.insert(schema.openappaOperationsTable).values(
    Object.entries(params.calls).map(([callId, { tool, args }]) => ({
      ...scope,
      operationId: `call:${callId}`,
      status: "complete" as const,
      input: {
        semantic: {
          event: "tool_call",
          tool: `drive_prod__${tool}`,
          arguments: args,
        },
      },
      decision: { decision: "allow_call" },
    })),
  );
}

// === tools/list: the tools the battery opens list their arguments ===

const text = { type: "string" };
const flag = { type: "boolean" };
const page = { pageSize: { type: "integer" }, pageToken: text };
const snippets = {
  excludeContentSnippets: flag,
  snippetVerbosity: text,
  includeExternalityState: flag,
};
const byId = { required: ["fileId"], properties: { fileId: text } };
const SCHEMAS = {
  read_file_content: {
    required: ["fileId"],
    properties: { fileId: text, includeComments: flag },
  },
  download_file_content: {
    required: ["fileId"],
    properties: { fileId: text, exportMimeType: text, revisionId: text },
  },
  get_file_metadata: {
    required: ["fileId"],
    properties: { fileId: text, includeRichMetadata: flag, ...snippets },
  },
  get_file_permissions: byId,
  list_file_revisions: byId,
  list_shared_drives: { properties: { query: text, ...page } },
  get_shared_drive_metadata: {
    required: ["sharedDriveId"],
    properties: { sharedDriveId: text },
  },
  list_recent_files: { properties: { ...page, ...snippets, orderBy: text } },
  search_files: {
    properties: {
      ...page,
      ...snippets,
      orderBy: text,
      query: text,
      includeRichMetadata: flag,
    },
  },
  copy_file: {
    required: ["fileId"],
    properties: {
      fileId: text,
      parentId: text,
      pregeneratedId: text,
      title: text,
    },
  },
  create_file: {
    required: ["title"],
    properties: {
      addAppProperties: { type: "array" },
      base64Content: text,
      contentMimeType: text,
      disableConversionToGoogleType: flag,
      inheritedPermissionsDisabled: flag,
      parentId: text,
      textContent: text,
      title: text,
    },
  },
  share_file: {},
  trash_file: {},
  update_file: {
    required: ["fileId"],
    properties: {
      description: text,
      // Google lists no type for this one.
      downloadRestriction: {},
      etag: text,
      fileId: text,
      parentId: text,
      starred: flag,
      title: text,
      writersCanShare: flag,
    },
  },
  add_comment_reply: {},
  request_access: {},
  resolve_comment_thread: {},
  upload_file_revision: {
    required: ["fileId"],
    properties: {
      base64Content: text,
      contentMimeType: text,
      etag: text,
      fileId: text,
      textContent: text,
    },
  },
};
