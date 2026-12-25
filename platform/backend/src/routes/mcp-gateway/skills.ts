import { TimeInMs } from "@archestra/shared";
import { LRUCacheManager } from "@/cache-manager";
import type { TokenAuthContext } from "@/clients/mcp-client";
import logger from "@/logging";
import { SkillModel } from "@/models";
import {
  resolveExposedSkill,
  resolveExposedSkills,
  type SkillUriResolution,
} from "@/services/agent-skill-resolution";
import {
  type PublishedMcpSkill,
  resolvePublishedMcpSkill,
  resolvePublishedMcpSkills,
} from "@/services/gateway-mcp-skill-publication";
import {
  findPublishedSkillFile,
  renderSkillManifest,
  resolveSkillPublicationArtifacts,
  type SkillPublicationArtifacts,
} from "@/services/skill-publication";
import { readVerifiedMcpSkillResource } from "@/skills/mcp-external";
import { SKILL_MANIFEST_FILENAME } from "@/skills/parser";
import {
  buildMcpSkillUri,
  buildSkillManifestUri,
  buildSkillUri,
  parseMcpSkillUri,
  parseSkillUri,
} from "@/skills/skill-uri";
import {
  hasPublishableFilePathSet,
  isPublishableSkillFilePath,
} from "@/skills/validation";
import { agentOwner, type PublishableSkill } from "@/types";
import { buildPrivateListCacheHint } from "./protocol";

/**
 * MCP Skills extension (`io.modelcontextprotocol/skills`) at the gateway.
 *
 * Publishes Archestra's own skills as `skill://` resources per SEP-2640. Which
 * skills a given gateway publishes is decided entirely by
 * services/agent-skill-resolution — this module only renders what that returns
 * onto the wire.
 *
 * Hand-rolled at the route, like the Tasks extension, rather than going through
 * the SDK: `skills/list` and `skills/get` are extension methods the SDK has no
 * handler slot for. Reads are the exception — `resources/read` is an ordinary
 * SDK request whose handler accepts any URI, so the `skill://` branch lives
 * there (see `serveSkillResource`, called from utils.ts) instead of here.
 *
 * The published bytes and their digests come from services/skill-publication,
 * which reads them off the skill's own rows (written with the content they
 * cover) — this module never hashes anything itself.
 *
 * Skills that upstream MCP servers publish, republished by this gateway under
 * the `skill://archestra/mcp/...` form, are served from the same surface:
 * their listing from the upstream's synced metadata
 * (services/gateway-mcp-skill-publication), their bytes read live from the
 * upstream and verified against the digests that listing advertised.
 */

const SKILL_METHODS = new Set([
  "skills/list",
  "skills/get",
  "resources/directory/read",
]);

const DIRECTORY_MIME_TYPE = "inode/directory";
const DEFAULT_PAGE_SIZE = 50;

/** Withheld-skill warnings repeat on every listing; log once an hour. */
const withheldWarnThrottle = new LRUCacheManager<true>({
  maxSize: 1_000,
  defaultTtl: TimeInMs.Hour,
});

export function isSkillMethod(body: unknown): boolean {
  return (
    isRecord(body) &&
    typeof body.method === "string" &&
    SKILL_METHODS.has(body.method) &&
    // Requests only. A notification (no id) must get no response, so it is
    // not this surface's to answer: it falls through to the SDK transport,
    // whose notification path replies 202 with no body.
    "id" in body
  );
}

/** Serve skills/list, skills/get, and resources/directory/read. */
export async function handleSkillMethod(params: {
  body: unknown;
  agentId: string;
  /** The user behind the gateway token; null for a token with no user. */
  callerUserId: string | null;
}): Promise<
  | { result: Record<string, unknown> }
  | { error: { code: number; message: string } }
> {
  const { body, agentId, callerUserId } = params;
  const method = isRecord(body) ? body.method : undefined;
  const bodyParams = isRecord(body) && isRecord(body.params) ? body.params : {};

  switch (method) {
    case "skills/list":
      return await handleList({ agentId, bodyParams });
    case "skills/get":
      return await handleGet({ agentId, callerUserId, bodyParams });
    case "resources/directory/read":
      return await handleDirectoryRead({ agentId, callerUserId, bodyParams });
    default:
      return {
        error: { code: -32601, message: `Method not found: ${method}` },
      };
  }
}

/**
 * Serve a `skill://` URI as an ordinary `resources/read` result, or return null
 * if the URI is not a skill this gateway publishes.
 *
 * Null is a verdict, not a routing hint: the read handler reserves the whole
 * skill://archestra namespace and answers null with not-found, never by
 * proxying upstream — otherwise a connected server could serve its own bytes
 * under the platform's prefix. An unexposed skill and an unknown URI are
 * indistinguishable from outside: a `skill://` URI names a skill, it does not
 * grant access to one.
 */
export async function serveSkillResource(params: {
  uri: string;
  agentId: string;
  /** The user behind the gateway token; null for a token with no user. */
  callerUserId: string | null;
  /** The gateway token, for reading a republished upstream skill. */
  tokenAuth?: TokenAuthContext;
}): Promise<
  | { contents: Array<Record<string, unknown>> }
  | { error: { code: number; message: string } }
  | null
> {
  const mcp = parseMcpSkillUri(params.uri);
  if (mcp) return await serveMcpSkillResource({ ...params, parsed: mcp });

  const parsed = parseSkillUri(params.uri);
  if (!parsed) return null;

  const resolution = await resolveExposedSkill({
    agentId: params.agentId,
    name: parsed.name,
    authorId: parsed.authorId,
    callerUserId: params.callerUserId,
  });
  if (resolution && "ambiguous" in resolution) {
    return { error: ambiguousSkillError(params.uri, resolution.ambiguous) };
  }
  const skill = resolution?.skill;
  if (!skill) return null;

  const artifacts = await loadArtifacts(skill);
  if (!isServable(skill, artifacts)) return null;

  if (parsed.filePath === SKILL_MANIFEST_FILENAME) {
    // The only place a skill body is read: the resolution path projects
    // `content` away because nothing else on this surface renders one. Composed
    // from this read alone, never from `artifacts` — those were resolved off a
    // snapshot taken before it, and pairing a blob from one moment with a body
    // from another serves bytes no digest of this skill has ever covered.
    const source = await SkillModel.findManifestSourceById(skill.id);
    if (!source) return null;
    return {
      contents: [
        {
          uri: params.uri,
          mimeType: "text/markdown",
          text: renderSkillManifest(source),
        },
      ],
    };
  }

  const file = await findPublishedSkillFile({
    skillId: skill.id,
    path: parsed.filePath,
  });
  if (!file) return null;

  return {
    contents: [
      {
        uri: params.uri,
        mimeType: guessMimeType(file.path),
        // Binary assets are stored base64 and go back as a blob; the digest
        // covers the decoded bytes either way.
        ...(file.encoding === "base64"
          ? { blob: file.content }
          : { text: file.content }),
      },
    ],
  };
}

// =============================================================================
// Internal helpers
// =============================================================================

/**
 * List Archestra's own skills, then the upstream skills this gateway
 * republishes, as one listing.
 *
 * Two keyset phases, one after the other: the cursor names the phase and the
 * last id emitted in it. A page that exhausts the first phase is filled from
 * the second, and a first phase that ends exactly on a page boundary still
 * looks ahead into the second, so `nextCursor` is absent only when both are
 * done.
 */
async function handleList(params: {
  agentId: string;
  bodyParams: Record<string, unknown>;
}): Promise<
  | { result: Record<string, unknown> }
  | { error: { code: number; message: string } }
> {
  const cursor = decodeCursor(params.bodyParams.cursor);
  if (cursor.verdict === "invalid") {
    return { error: { code: -32602, message: "Invalid cursor" } };
  }

  const entries: Array<Record<string, unknown>> = [];
  let mcpAfterId: string | undefined;
  let remaining = DEFAULT_PAGE_SIZE;

  if (cursor.verdict !== "resume-mcp") {
    // The page comes back already settled: everything a window could turn out
    // to be entirely made of — excluded skills, skills with unnameable file
    // paths, rows still missing their publication artifacts — is filtered
    // inside the query the LIMIT sits on, so a page is full of skills that
    // will render. Withholding after the window was cut is what used to
    // answer empty-with-a-cursor, and plenty of clients stop on an empty page.
    const exposure = await resolveExposedSkills({
      agentId: params.agentId,
      afterId: cursor.verdict === "resume" ? cursor.afterId : undefined,
      limit: DEFAULT_PAGE_SIZE,
    });
    if (!exposure) {
      return { error: { code: -32602, message: "Unknown agent" } };
    }

    const artifacts = await resolveSkillPublicationArtifacts(exposure.skills);
    // `buildSkillEntry` can still return null, but now only for a row deleted
    // or invalidated between the two reads — a race that resolves itself on
    // the next page (the backfill tick re-digests an invalidated row), never a
    // systematic property of the catalog.
    for (const skill of exposure.skills) {
      const entry = buildSkillEntry(skill, artifacts.get(skill.id));
      if (entry) entries.push(entry);
    }

    const lastScanned = exposure.skills.at(-1);
    if (exposure.hasMore && lastScanned) {
      return listResult(entries, encodeCursor({ afterId: lastScanned.id }));
    }
    remaining = DEFAULT_PAGE_SIZE - exposure.skills.length;
  } else {
    mcpAfterId = cursor.afterId;
  }

  const mcp = await resolvePublishedMcpSkills({
    agentId: params.agentId,
    afterId: mcpAfterId,
    limit: remaining,
  });
  if (!mcp) {
    return { error: { code: -32602, message: "Unknown agent" } };
  }
  entries.push(...mcp.skills.map(buildMcpSkillEntry));

  if (!mcp.hasMore) return listResult(entries);
  // With no room left on this page the MCP phase starts on the next one, from
  // its beginning; otherwise it resumes after the last upstream skill emitted.
  const lastMcp = mcp.skills.at(-1)?.publicationId ?? mcpAfterId;
  return listResult(entries, encodeCursor({ phase: "mcp", afterId: lastMcp }));
}

function listResult(
  entries: Array<Record<string, unknown>>,
  nextCursor?: string,
): { result: Record<string, unknown> } {
  return {
    result: {
      skills: entries,
      ...(nextCursor ? { nextCursor } : {}),
      ...buildPrivateListCacheHint(),
    },
  };
}

async function handleGet(params: {
  agentId: string;
  callerUserId: string | null;
  bodyParams: Record<string, unknown>;
}): Promise<
  | { result: Record<string, unknown> }
  | { error: { code: number; message: string } }
> {
  const uri = params.bodyParams.uri;
  if (typeof uri !== "string") {
    return { error: { code: -32602, message: "uri must be a string" } };
  }

  const mcp = parseMcpSkillUri(uri);
  if (mcp) {
    const skill =
      mcp.filePath === SKILL_MANIFEST_FILENAME
        ? await resolvePublishedMcpSkill({ agentId: params.agentId, ...mcp })
        : null;
    if (!skill) {
      return { error: { code: -32602, message: `Unknown skill: ${uri}` } };
    }
    return { result: { skill: buildMcpSkillEntry(skill) } };
  }

  const parsed = parseSkillUri(uri);
  const resolution =
    parsed && parsed.filePath === SKILL_MANIFEST_FILENAME
      ? await resolveExposedSkill({
          agentId: params.agentId,
          name: parsed.name,
          authorId: parsed.authorId,
          callerUserId: params.callerUserId,
        })
      : null;
  if (resolution && "ambiguous" in resolution) {
    return { error: ambiguousSkillError(uri, resolution.ambiguous) };
  }
  const skill = resolvedSkill(resolution);
  // An unexposed skill and a nonexistent one answer identically, so the
  // response cannot be used to probe what other gateways publish.
  if (!skill) {
    return { error: { code: -32602, message: `Unknown skill: ${uri}` } };
  }

  const entry = buildSkillEntry(skill, await loadArtifacts(skill));
  if (!entry) {
    return { error: { code: -32602, message: `Unknown skill: ${uri}` } };
  }

  return { result: { skill: entry } };
}

/**
 * List a directory inside a skill.
 *
 * Nothing stores directories: a version's files are a flat list of paths, and
 * `SKILL.md` is not among them at all (it lives on the version row). So the
 * listing is synthesized — direct children come out as files, deeper paths
 * collapse into one synthetic `inode/directory` entry each, and the root
 * additionally carries a synthetic `SKILL.md`.
 */
async function handleDirectoryRead(params: {
  agentId: string;
  callerUserId: string | null;
  bodyParams: Record<string, unknown>;
}): Promise<
  | { result: Record<string, unknown> }
  | { error: { code: number; message: string } }
> {
  const uri = params.bodyParams.uri;
  if (typeof uri !== "string") {
    return { error: { code: -32602, message: "uri must be a string" } };
  }

  const mcp = parseMcpSkillUri(uri);
  if (mcp) {
    const skill = await resolvePublishedMcpSkill({
      agentId: params.agentId,
      ...mcp,
    });
    const listing = skill
      ? listSkillDirectory({
          filePath: mcp.filePath,
          paths: skill.layout.files.map((file) => file.path),
          fileUri: (path) => buildMcpSkillFileUri(skill, path),
        })
      : null;
    return listing
      ? { result: listing }
      : { error: { code: -32602, message: `Unknown directory: ${uri}` } };
  }

  const parsed = parseSkillUri(uri);
  const resolution = parsed
    ? await resolveExposedSkill({
        agentId: params.agentId,
        name: parsed.name,
        authorId: parsed.authorId,
        callerUserId: params.callerUserId,
      })
    : null;
  if (resolution && "ambiguous" in resolution) {
    return { error: ambiguousSkillError(uri, resolution.ambiguous) };
  }
  const skill = resolvedSkill(resolution);
  if (!skill || !parsed) {
    return { error: { code: -32602, message: `Unknown directory: ${uri}` } };
  }

  const artifacts = await loadArtifacts(skill);
  if (!isServable(skill, artifacts)) {
    return { error: { code: -32602, message: `Unknown directory: ${uri}` } };
  }

  const listing = listSkillDirectory({
    filePath: parsed.filePath,
    paths: artifacts.files.map((file) => file.path),
    fileUri: (path) => buildSkillFileUri(skill, path),
  });
  return listing
    ? { result: listing }
    : { error: { code: -32602, message: `Unknown directory: ${uri}` } };
}

/**
 * Synthesize one directory of a skill from its flat file paths: direct
 * children come out as files, deeper paths collapse into one synthetic
 * `inode/directory` entry each, and the root additionally carries the
 * `SKILL.md` no file list includes. Null when the path names no directory.
 */
function listSkillDirectory(params: {
  /** The directory inside the skill; `""` for its root. */
  filePath: string;
  /** Every file of the skill except `SKILL.md`. */
  paths: string[];
  fileUri: (path: string) => string;
}): Record<string, unknown> | null {
  const prefix = params.filePath ? `${params.filePath}/` : "";
  const isRoot = prefix === "";

  const files: Array<Record<string, unknown>> = [];
  const directories = new Set<string>();

  for (const path of params.paths) {
    if (!path.startsWith(prefix)) continue;
    const remainder = path.slice(prefix.length);
    const separator = remainder.indexOf("/");

    if (separator === -1) {
      files.push({
        uri: params.fileUri(path),
        name: remainder,
        mimeType: guessMimeType(path),
      });
    } else {
      directories.add(remainder.slice(0, separator));
    }
  }

  // A path that matched nothing is not a directory. The root always exists —
  // every skill has a SKILL.md — so it is exempt.
  if (!isRoot && files.length === 0 && directories.size === 0) return null;

  const manifestChild = isRoot
    ? [
        {
          uri: params.fileUri(SKILL_MANIFEST_FILENAME),
          name: SKILL_MANIFEST_FILENAME,
          mimeType: "text/markdown",
        },
      ]
    : [];

  const directoryChildren = [...directories].sort().map((name) => ({
    uri: params.fileUri(`${prefix}${name}`),
    name,
    mimeType: DIRECTORY_MIME_TYPE,
  }));

  return {
    resources: [...manifestChild, ...files, ...directoryChildren],
    ...buildPrivateListCacheHint(),
  };
}

/**
 * Serve one file of a republished upstream skill: read live from the
 * installation that serves it, with the gateway's identity, and verified
 * against the digest the gateway's listing advertised for it.
 *
 * Bytes that no longer match fail the read (the upstream error propagates to
 * the read handler, which answers it as a failed read) rather than being
 * served under a digest that does not cover them; the next listing, after the
 * upstream's metadata refreshes, advertises the new digest.
 */
async function serveMcpSkillResource(params: {
  uri: string;
  agentId: string;
  tokenAuth?: TokenAuthContext;
  parsed: NonNullable<ReturnType<typeof parseMcpSkillUri>>;
}): Promise<{ contents: Array<Record<string, unknown>> } | null> {
  const skill = await resolvePublishedMcpSkill({
    agentId: params.agentId,
    ...params.parsed,
  });
  if (!skill) return null;

  const isManifest = params.parsed.filePath === SKILL_MANIFEST_FILENAME;
  const resource = isManifest
    ? skill.layout.manifest
    : skill.layout.files.find((file) => file.path === params.parsed.filePath);
  if (!resource) return null;

  const file = await readVerifiedMcpSkillResource({
    mcpServerId: skill.mcpServerId,
    resource: { uri: resource.upstreamUri, digest: resource.digest },
    manifestName: isManifest ? skill.name : undefined,
    owner: agentOwner(params.agentId),
    tokenAuth: params.tokenAuth,
  });
  return {
    contents: [
      {
        uri: params.uri,
        mimeType: isManifest
          ? "text/markdown"
          : guessMimeType(params.parsed.filePath),
        ...(file.encoding === "base64"
          ? { blob: file.content }
          : { text: file.content }),
      },
    ],
  };
}

/** Render a republished upstream skill as a SEP-2640 entry. */
function buildMcpSkillEntry(skill: PublishedMcpSkill): Record<string, unknown> {
  const manifestUri = buildMcpSkillFileUri(skill, SKILL_MANIFEST_FILENAME);
  return {
    uri: manifestUri,
    frontmatter: skill.frontmatter,
    resources: [
      { uri: manifestUri, digest: skill.layout.manifest.digest },
      ...skill.layout.files.map((file) => ({
        uri: buildMcpSkillFileUri(skill, file.path),
        digest: file.digest,
      })),
    ],
  };
}

function buildMcpSkillFileUri(
  skill: PublishedMcpSkill,
  filePath: string,
): string {
  return buildMcpSkillUri({
    publicationId: skill.publicationId,
    name: skill.name,
    filePath,
  });
}

/**
 * Render one skill as a SEP-2640 entry, or null when a stored file path is one
 * no `skill://` URI can name.
 *
 * Withholding the whole skill is the correct failure there: an entry listing a
 * resource no host can fetch and verify is, to a conforming host, tampering
 * with the skill — so a legacy path that only an edit can fix takes the skill
 * off the surface rather than publishing something unverifiable.
 */
function buildSkillEntry(
  skill: PublishableSkill,
  artifacts: SkillPublicationArtifacts | undefined,
): Record<string, unknown> | null {
  if (!isServable(skill, artifacts)) return null;

  const manifestUri = buildSkillManifestUri(skillUriParts(skill));

  return {
    uri: manifestUri,
    // Read back from the published bytes, not rebuilt from the row, so the
    // entry and the manifest it addresses always describe the same fields.
    frontmatter: artifacts.frontmatter,
    // `resources` must enumerate the skill completely — SKILL.md included —
    // because a host treats a read of anything unlisted as a verification
    // failure.
    resources: [
      { uri: manifestUri, digest: artifacts.digest },
      ...artifacts.files.map((file) => ({
        uri: buildSkillFileUri(skill, file.path),
        digest: file.digest,
      })),
    ],
  };
}

async function loadArtifacts(
  skill: PublishableSkill,
): Promise<SkillPublicationArtifacts | undefined> {
  const artifacts = await resolveSkillPublicationArtifacts([skill]);
  return artifacts.get(skill.id);
}

/**
 * Whether a skill is fit to serve: it still exists, and every stored file
 * path is expressible as a `skill://` URI that round-trips.
 */
function isServable(
  skill: PublishableSkill,
  artifacts: SkillPublicationArtifacts | undefined,
): artifacts is SkillPublicationArtifacts {
  if (!artifacts) return false;
  return hasPublishablePaths(
    skill,
    artifacts.files.map((file) => file.path),
  );
}

/**
 * Whether every one of a skill's stored file paths can be named by a
 * `skill://` URI that round-trips.
 *
 * Rows written before path validation existed can fail this. `skills/list`
 * reaches the same verdict in SQL and never offers such a skill here, so what
 * remains is the by-key surface — a client that addresses the skill directly.
 * That is also where the warning is worth emitting: it names a skill someone
 * tried to reach, rather than repeating the whole catalog's backlog on every
 * listing. It stays throttled because such a skill can stay in this state
 * indefinitely and a client retries.
 */
function hasPublishablePaths(
  skill: PublishableSkill,
  paths: string[],
): boolean {
  const unpublishablePath = paths.find(
    (path) => !isPublishableSkillFilePath(path),
  );
  if (!unpublishablePath && hasPublishableFilePathSet(paths)) return true;

  if (!withheldWarnThrottle.get(skill.id)) {
    withheldWarnThrottle.set(skill.id, true);
    logger.warn(
      {
        skillId: skill.id,
        skillName: skill.name,
        // Absent when the paths are individually fine but collide as a set —
        // one is a directory the other sits in, which is a property of the
        // pair rather than of any single path.
        unpublishablePath,
      },
      "Skill withheld from MCP listing: a stored file path cannot be named by a skill:// URI, or one path is a directory another sits in; rename the file to publish it",
    );
  }
  return false;
}

function skillUriParts(skill: PublishableSkill): {
  authorId: string | null;
  name: string;
} {
  // The author segment is the key a name is unique under: the author, or the
  // service account that wrote the skill. A skill with neither is bare.
  return {
    authorId: skill.authorId ?? skill.createdByServiceAccountId,
    name: skill.name,
  };
}

function resolvedSkill(
  resolution: SkillUriResolution,
): PublishableSkill | null {
  return resolution && "skill" in resolution ? resolution.skill : null;
}

/**
 * The answer to a bare URI that names several skills the caller can see: an
 * Invalid Params error that lists the author-form URI of each, so the client
 * can pick one. It names only skills the caller can already read.
 */
function ambiguousSkillError(
  uri: string,
  matches: PublishableSkill[],
): { code: number; message: string } {
  const candidates = matches
    .map((skill) => buildSkillManifestUri(skillUriParts(skill)))
    .sort();
  return {
    code: -32602,
    message: `Ambiguous skill URI: ${uri} names ${matches.length} skills. Use one of: ${candidates.join(", ")}`,
  };
}

function buildSkillFileUri(skill: PublishableSkill, filePath: string): string {
  return buildSkillUri({ ...skillUriParts(skill), filePath });
}

/**
 * The cursor is the listing phase and the last id emitted in it, and nothing
 * else: `{afterId}` while Archestra's own skills are being listed, and
 * `{phase: "mcp", afterId?}` once the listing has moved on to republished
 * upstream skills (no `afterId` when that phase starts on the next page).
 *
 * Keyset paging needs no guard against the set changing underneath it: an id is
 * a position in the ordering rather than an offset into a materialized list, so
 * a skill created, deleted or excluded between pages shifts nothing. It used to
 * carry a fingerprint of the whole exposed set precisely because that set WAS
 * materialized per page — which is the read this surface no longer does.
 *
 * Encoded rather than sent raw so it stays opaque: a client that reconstructs
 * a cursor by hand pins a format that is free to change.
 */
function encodeCursor(
  cursor: { afterId: string } | { phase: "mcp"; afterId: string | undefined },
): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

/**
 * Absent, resumable (in one phase or the other), or invalid — distinct
 * verdicts, because MCP pagination distinguishes them: no cursor starts a
 * listing, and a cursor this surface could never have issued answers `-32602`
 * rather than silently restarting from page one, which a client mid-listing
 * would read as the catalog beginning again.
 *
 * A cursor without `phase` reads only `afterId`, ignoring any other field — so
 * a cursor issued before the fingerprint was dropped, or before upstream
 * skills were listed, still resumes rather than erroring a listing mid-flight.
 *
 * An id must be a UUID, not merely a string: it lands in an `id > $1` compare
 * against a `uuid` column, so any other spelling makes Postgres raise `invalid
 * input syntax for type uuid` from inside the listing query. A cursor is
 * client-held and therefore client-editable, so that is a reachable input —
 * and one no cursor this surface issued can contain, hence the same invalid
 * verdict the decode failures get. A well-formed cursor whose skill has since
 * vanished stays valid: keyset paging reads the id as a position in the
 * ordering, not a row that must still exist.
 */
function decodeCursor(
  raw: unknown,
):
  | { verdict: "absent" }
  | { verdict: "resume"; afterId: string }
  | { verdict: "resume-mcp"; afterId: string | undefined }
  | { verdict: "invalid" } {
  if (raw === undefined) return { verdict: "absent" };
  if (typeof raw !== "string") return { verdict: "invalid" };
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(raw, "base64url").toString("utf8"),
    );
    if (isRecord(parsed) && parsed.phase === "mcp") {
      if (parsed.afterId === undefined) {
        return { verdict: "resume-mcp", afterId: undefined };
      }
      if (
        typeof parsed.afterId === "string" &&
        UUID_PATTERN.test(parsed.afterId)
      ) {
        return { verdict: "resume-mcp", afterId: parsed.afterId };
      }
    } else if (
      isRecord(parsed) &&
      parsed.phase === undefined &&
      typeof parsed.afterId === "string" &&
      UUID_PATTERN.test(parsed.afterId)
    ) {
      return { verdict: "resume", afterId: parsed.afterId };
    }
  } catch {
    // Undecodable — falls through to the invalid verdict below.
  }
  return { verdict: "invalid" };
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function guessMimeType(path: string): string {
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return MIME_TYPES[extension] ?? "application/octet-stream";
}

const MIME_TYPES: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  mdx: "text/markdown",
  txt: "text/plain",
  json: "application/json",
  yaml: "application/yaml",
  yml: "application/yaml",
  py: "text/x-python",
  js: "text/javascript",
  ts: "text/typescript",
  sh: "application/x-sh",
  csv: "text/csv",
  html: "text/html",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  svg: "image/svg+xml",
  pdf: "application/pdf",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  // Arrays are excluded: `params: []` is not a params object, and treating one
  // as such would silently read every field as undefined.
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
