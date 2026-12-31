import { createHash } from "node:crypto";
import { MCP_SKILLS_EXTENSION_ID } from "@archestra/shared";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { z } from "zod";
import { callerOf } from "@/auth/permission-gated";
import mcpClient, { type TokenAuthContext } from "@/clients/mcp-client";
import type { DirectServerSession } from "@/clients/mcp-server-extensions";
import logger from "@/logging";
import { McpCatalogSkillModel } from "@/models";
import type { ResolvedEnterpriseTransportCredential } from "@/services/identity-providers/enterprise-managed/broker";
import {
  MAX_FILES_PER_SKILL,
  MAX_SKILL_FILE_BYTES,
} from "@/skills/github-import";
import {
  deriveSkillFileKind,
  parseSkillManifest,
  SKILL_MANIFEST_FILENAME,
} from "@/skills/parser";
import {
  hasPublishableFilePathSet,
  isPublishableSkillFilePath,
} from "@/skills/validation";
import {
  ApiError,
  type McpSkillMetadataInput,
  type McpSkillResource,
  type ToolOwner,
} from "@/types";

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_LIST_PAGES = 100;
const MAX_SKILLS_PER_PAGE = 1_000;
const MAX_CATALOG_SKILLS = 5_000;
const MAX_FRONTMATTER_BYTES = 64 * 1024;
const MAX_TOTAL_SKILL_BYTES = 50 * 1024 * 1024;

const ResourceSchema = z.object({
  uri: z.string().max(2_048),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/i),
});
const EntrySchema = z
  .object({
    uri: z.string().max(2_048),
    frontmatter: z.record(z.string(), z.unknown()).default({}),
    resources: z
      .array(ResourceSchema)
      .max(MAX_FILES_PER_SKILL + 1)
      .nullable()
      .optional(),
  })
  .refine(
    (entry) =>
      Buffer.byteLength(JSON.stringify(entry.frontmatter)) <=
      MAX_FRONTMATTER_BYTES,
    "MCP Skill frontmatter exceeds the metadata limit",
  );
const ListResultSchema = z.object({
  skills: z.array(EntrySchema).max(MAX_SKILLS_PER_PAGE),
  nextCursor: z.string().optional(),
});
const GetResultSchema = z.object({ skill: EntrySchema });

async function syncMcpCatalogSkillMetadata(params: {
  catalogId: string;
  mcpServerId: string;
  enterpriseTransportCredential?: ResolvedEnterpriseTransportCredential;
  owner?: ToolOwner;
  tokenAuth?: TokenAuthContext;
}): Promise<void> {
  const generation = await McpCatalogSkillModel.beginRefresh(params.catalogId);
  if (generation === null) return;
  const skills = await mcpClient.withSkillsSession({
    caller: { kind: "internal", purpose: "skills-discovery" },
    mcpServerId: params.mcpServerId,
    enterpriseTransportCredential: params.enterpriseTransportCredential,
    owner: params.owner,
    tokenAuth: params.tokenAuth,
    run: async (client, session) => {
      if (!declaresSkills(session)) return [];
      return listSkills(client);
    },
  });
  await McpCatalogSkillModel.syncCatalog({
    catalogId: params.catalogId,
    generation,
    skills: skills.map(toMetadata),
  });
}

/** Best-effort companion to tool sync: retain the previous listing on error. */
export async function refreshMcpSkillMetadata(params: {
  catalogId: string;
  mcpServerId: string;
  enterpriseTransportCredential?: ResolvedEnterpriseTransportCredential;
  owner?: ToolOwner;
  tokenAuth?: TokenAuthContext;
}): Promise<void> {
  try {
    await syncMcpCatalogSkillMetadata(params);
  } catch (error) {
    logger.warn(
      {
        catalogId: params.catalogId,
        mcpServerId: params.mcpServerId,
        error,
      },
      "MCP Skills metadata refresh failed; retaining the previous listing",
    );
  }
}

/**
 * A resource is gone, or its bytes are not the ones its digest names. On a
 * read against a session's pin, this is the server having changed the skill.
 */
export class McpSkillResourceChangedError extends ApiError {
  constructor(message: string) {
    super(502, message);
  }
}

/** What every read of an MCP-served skill takes. */
interface ExternalMcpSkillReadParams {
  mcpServerId: string;
  uri: string;
  /**
   * The resources a session pinned when it first loaded the skill. The read
   * then uses these digests instead of asking the server what the skill is
   * now, so bytes that changed since fail verification.
   */
  pinnedResources?: McpSkillResource[];
  owner?: ToolOwner;
  tokenAuth?: TokenAuthContext;
}

/** A skill's instructions and the files it lists, without their contents. */
export interface ExternalMcpSkillManifest {
  uri: string;
  name: string;
  description: string;
  content: string;
  /** `sha256:` digest of the SKILL.md bytes: the version of the skill. */
  manifestDigest: string;
  /** Every resource of the skill as read now, the manifest included. */
  resources: McpSkillResource[];
  files: Array<{ path: string; kind: ReturnType<typeof deriveSkillFileKind> }>;
}

/**
 * Read a skill's SKILL.md, verified against its digest, and list its files.
 * No file is fetched: a caller that needs one reads it with
 * {@link readExternalMcpSkillFile}, so a skill with many large references
 * costs one request to load.
 */
export async function readExternalMcpSkillManifest(
  params: ExternalMcpSkillReadParams,
): Promise<ExternalMcpSkillManifest> {
  return mcpClient.withSkillsSession({
    caller: callerOf(params.tokenAuth),
    mcpServerId: params.mcpServerId,
    owner: params.owner,
    tokenAuth: params.tokenAuth,
    run: async (client, session) =>
      (await openSkill({ client, session, params })).manifest,
  });
}

/** Read one file of a skill by its path, verified against its digest. */
export async function readExternalMcpSkillFile(
  params: ExternalMcpSkillReadParams & {
    /** The skill's resources as the manifest read returned them. */
    resources: McpSkillResource[];
    path: string;
  },
): Promise<{ content: string; encoding: "utf8" | "base64" } | null> {
  const root = skillRoot(params.uri);
  const resource = params.resources.find(
    (candidate) =>
      relativeSkillPathOrNull(root, candidate.uri) === params.path &&
      params.path !== SKILL_MANIFEST_FILENAME,
  );
  if (!resource) return null;
  const file = await mcpClient.withSkillsSession({
    caller: callerOf(params.tokenAuth),
    mcpServerId: params.mcpServerId,
    owner: params.owner,
    tokenAuth: params.tokenAuth,
    run: (client) => readVerifiedResource(client, resource),
  });
  return { content: file.content, encoding: file.encoding };
}

/** Read a skill with the contents of every file it lists. */
export async function readExternalMcpSkill(
  params: ExternalMcpSkillReadParams,
): Promise<
  Omit<ExternalMcpSkillManifest, "files"> & {
    files: Array<{
      path: string;
      content: string;
      encoding: "utf8" | "base64";
      kind: ReturnType<typeof deriveSkillFileKind>;
    }>;
  }
> {
  return mcpClient.withSkillsSession({
    caller: callerOf(params.tokenAuth),
    mcpServerId: params.mcpServerId,
    owner: params.owner,
    tokenAuth: params.tokenAuth,
    run: async (client, session) => {
      const { manifest, manifestBytes, root } = await openSkill({
        client,
        session,
        params,
      });
      const files = [];
      let totalBytes = manifestBytes;
      for (const resource of manifest.resources) {
        const path = relativeSkillPath(root, resource.uri);
        if (path === SKILL_MANIFEST_FILENAME) continue;
        const file = await readVerifiedResource(client, resource);
        totalBytes += file.byteLength;
        if (totalBytes > MAX_TOTAL_SKILL_BYTES) {
          throw new ApiError(422, "This skill exceeds the total size limit");
        }
        files.push({
          path,
          content: file.content,
          encoding: file.encoding,
          kind: deriveSkillFileKind(path),
        });
      }
      return { ...manifest, files };
    },
  });
}

/**
 * Where each of an upstream skill's resources lands inside the skill, as the
 * gateway republishes it.
 */
export interface McpSkillLayout {
  manifest: { upstreamUri: string; digest: string };
  files: Array<{ path: string; upstreamUri: string; digest: string }>;
}

/**
 * Lay an upstream skill's advertised resources out as a skill directory, or
 * return null when the set cannot be republished faithfully.
 *
 * A host verifies a skill against the complete `resources` list it was given,
 * so a set that cannot be mapped one-to-one onto gateway URIs is withheld
 * whole rather than published partly: exactly one `SKILL.md` at the root,
 * every resource under the skill's root, no two resources on the same path,
 * and every path one a `skill://` URI can name and that can coexist with the
 * others as one directory tree — the bar Archestra's own skills meet.
 */
export function layOutMcpSkillResources(params: {
  uri: string;
  resources: McpSkillResource[] | null;
}): McpSkillLayout | null {
  const { resources } = params;
  if (!params.uri.endsWith(`/${SKILL_MANIFEST_FILENAME}`)) return null;
  if (
    !resources ||
    resources.length === 0 ||
    resources.length > MAX_FILES_PER_SKILL + 1
  ) {
    return null;
  }

  const root = skillRoot(params.uri);
  let manifest: McpSkillLayout["manifest"] | null = null;
  const files: McpSkillLayout["files"] = [];
  const paths = new Set<string>();
  for (const resource of resources) {
    const path = relativeSkillPathOrNull(root, resource.uri);
    if (path === null || paths.has(path)) return null;
    paths.add(path);
    // Published lowercase: the listing accepts either case, and a host
    // comparing against its own lowercase hex must not see a mismatch.
    const digest = resource.digest.toLowerCase();
    if (path === SKILL_MANIFEST_FILENAME) {
      manifest = { upstreamUri: resource.uri, digest };
    } else if (isPublishableSkillFilePath(path)) {
      files.push({ path, upstreamUri: resource.uri, digest });
    } else {
      return null;
    }
  }
  if (!manifest || !hasPublishableFilePathSet([...paths])) return null;
  return { manifest, files };
}

/**
 * Read one resource of an upstream skill through the installation that
 * serves it, verified against the digest the caller advertised for it.
 *
 * The digest is the one the gateway listed, not one the upstream re-declares
 * now: bytes that changed since the listing fail rather than being served
 * under a digest that no longer covers them.
 */
export async function readVerifiedMcpSkillResource(params: {
  mcpServerId: string;
  resource: McpSkillResource;
  /**
   * Set when the resource is the skill's `SKILL.md`: the name it is published
   * under, which the manifest must itself declare. The digest only proves the
   * bytes are the ones listed; a manifest naming another skill than its URI
   * does would still be refused by a conforming host.
   */
  manifestName?: string;
  owner?: ToolOwner;
  tokenAuth?: TokenAuthContext;
}): Promise<{ content: string; encoding: "utf8" | "base64" }> {
  const file = await mcpClient.withSkillsSession({
    caller: callerOf(params.tokenAuth),
    mcpServerId: params.mcpServerId,
    owner: params.owner,
    tokenAuth: params.tokenAuth,
    run: (client) => readVerifiedResource(client, params.resource),
  });
  if (params.manifestName !== undefined) {
    if (
      file.encoding !== "utf8" ||
      parseSkillManifest(file.content).name !== params.manifestName
    ) {
      throw new ApiError(
        502,
        `The MCP server's SKILL.md does not declare the skill "${params.manifestName}" it is listed as`,
      );
    }
  }
  return { content: file.content, encoding: file.encoding };
}

// ===== Internal helpers =====

/**
 * Resolve a skill's resources (pinned, or as the server lists them now) and
 * read its verified SKILL.md.
 */
async function openSkill(args: {
  client: Client;
  session: DirectServerSession;
  params: ExternalMcpSkillReadParams;
}): Promise<{
  manifest: ExternalMcpSkillManifest;
  manifestBytes: number;
  root: string;
}> {
  const { client, params } = args;
  if (!declaresSkills(args.session)) {
    throw new ApiError(404, "The MCP server no longer serves skills");
  }
  const resources =
    params.pinnedResources ?? (await listSkillResources(client, params.uri));
  if (resources.length === 0) {
    throw new ApiError(
      422,
      "This skill has no digest-backed resources to verify",
    );
  }
  if (resources.length > MAX_FILES_PER_SKILL + 1) {
    throw new ApiError(422, "This skill has too many resource files");
  }

  const root = skillRoot(params.uri);
  const files = resources.map((resource) => ({
    resource,
    path: relativeSkillPath(root, resource.uri),
  }));
  const manifestResource = files.find(
    (file) => file.path === SKILL_MANIFEST_FILENAME,
  )?.resource;
  const manifestFile = manifestResource
    ? await readVerifiedResource(client, manifestResource)
    : null;
  if (!manifestResource || manifestFile?.encoding !== "utf8") {
    throw new ApiError(422, "The skill does not provide a text SKILL.md");
  }
  const parsed = parseSkillManifest(manifestFile.content);
  return {
    root,
    manifestBytes: manifestFile.byteLength,
    manifest: {
      uri: params.uri,
      name: parsed.name,
      description: parsed.description,
      content: parsed.content,
      manifestDigest: manifestResource.digest.toLowerCase(),
      resources,
      files: files
        .filter((file) => file.path !== SKILL_MANIFEST_FILENAME)
        .map((file) => ({
          path: file.path,
          kind: deriveSkillFileKind(file.path),
        })),
    },
  };
}

/** The resources the server lists for the skill now. */
async function listSkillResources(
  client: Client,
  uri: string,
): Promise<McpSkillResource[]> {
  const result = await client.request(
    { method: "skills/get", params: { uri } },
    GetResultSchema,
    { timeout: REQUEST_TIMEOUT_MS },
  );
  if (result.skill.uri !== uri) {
    throw new ApiError(502, "The MCP server returned a different skill");
  }
  return result.skill.resources ?? [];
}

async function listSkills(
  client: Client,
): Promise<z.infer<typeof EntrySchema>[]> {
  const skills: z.infer<typeof EntrySchema>[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const result = await client.request(
      { method: "skills/list", params: cursor ? { cursor } : {} },
      ListResultSchema,
      { timeout: REQUEST_TIMEOUT_MS },
    );
    skills.push(...result.skills);
    if (skills.length > MAX_CATALOG_SKILLS) {
      throw new ApiError(422, "The MCP server advertises too many skills");
    }
    if (!result.nextCursor) return skills;
    cursor = result.nextCursor;
  }
  throw new ApiError(502, "The MCP server returned too many skill pages");
}

function declaresSkills(session: DirectServerSession): boolean {
  return Object.hasOwn(session.serverExtensions(), MCP_SKILLS_EXTENSION_ID);
}

async function readVerifiedResource(
  client: Client,
  resource: McpSkillResource,
): Promise<{
  content: string;
  encoding: "utf8" | "base64";
  byteLength: number;
}> {
  const response = await client.readResource(
    { uri: resource.uri },
    { timeout: REQUEST_TIMEOUT_MS },
  );
  const item = response.contents.find(
    (content) => content.uri === resource.uri,
  );
  if (!item) {
    throw new McpSkillResourceChangedError(`Missing resource ${resource.uri}`);
  }
  const bytes =
    "blob" in item && typeof item.blob === "string"
      ? Buffer.from(item.blob, "base64")
      : Buffer.from(
          "text" in item && typeof item.text === "string" ? item.text : "",
        );
  if (bytes.length > MAX_SKILL_FILE_BYTES) {
    throw new ApiError(422, `Resource ${resource.uri} exceeds the file limit`);
  }
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  // Hex is case-insensitive, and the listing schema accepts either case.
  if (digest !== resource.digest.toLowerCase()) {
    throw new McpSkillResourceChangedError(
      `Resource ${resource.uri} failed digest verification`,
    );
  }
  const binary = "blob" in item && typeof item.blob === "string";
  return {
    content: binary ? bytes.toString("base64") : bytes.toString("utf8"),
    encoding: binary ? "base64" : "utf8",
    byteLength: bytes.length,
  };
}

function skillRoot(uri: string): string {
  return uri.endsWith("/SKILL.md") ? uri.slice(0, -"/SKILL.md".length) : uri;
}

function relativeSkillPath(root: string, uri: string): string {
  if (!uri.startsWith(`${root}/`)) {
    throw new ApiError(422, `Resource ${uri} is outside the skill namespace`);
  }
  const path = relativeSkillPathOrNull(root, uri);
  if (path === null) {
    throw new ApiError(422, `Resource ${uri} has an unsafe path`);
  }
  return path;
}

/** A resource's path inside the skill rooted at `root`, or null if unsafe. */
function relativeSkillPathOrNull(root: string, uri: string): string | null {
  if (!uri.startsWith(`${root}/`)) return null;
  let path: string;
  try {
    path = decodeURIComponent(uri.slice(root.length + 1));
  } catch {
    return null;
  }
  if (!path || path.split("/").some((part) => part === ".." || part === ".")) {
    return null;
  }
  return path;
}

function stringField(value: Record<string, unknown>, field: string): string {
  const candidate = value[field];
  return typeof candidate === "string" ? candidate : "";
}

function toMetadata(skill: z.infer<typeof EntrySchema>): McpSkillMetadataInput {
  const name = stringField(skill.frontmatter, "name");
  if (name.length === 0 || name.length > 64) {
    throw new ApiError(422, "MCP Skill name is missing or too long");
  }
  const description = stringField(skill.frontmatter, "description");
  if (description.length > 2_048) {
    throw new ApiError(422, "MCP Skill description is too long");
  }
  return {
    uri: skill.uri,
    name,
    description,
    frontmatter: skill.frontmatter,
    resources: skill.resources ?? null,
  };
}
