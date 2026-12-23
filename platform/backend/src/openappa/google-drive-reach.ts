// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

import { createHash } from "node:crypto";
import { z } from "zod";
import { CacheKey, cacheManager } from "@/cache-manager";
import { ApiError } from "@/types";
import type { BatteryInstall } from "@/types/openappa-batteries";
import {
  type DriveLabelRule,
  type DriveMark,
  labelVerdict,
  limitsFiles,
} from "./google-drive-labels";
import { type NameLookup, nameLookup } from "./google-drive-lookup";
import {
  GoogleStatusError,
  getGoogleJson,
  workspaceDirectory,
} from "./google-workspace-directory";

export const DRIVE_API = "https://www.googleapis.com/drive/v3";

/** Audiences from narrowest to widest: the member alone, the Workspace, anyone. */
const CHAIN = ["self", "company", "public"] as const;
type Level = (typeof CHAIN)[number];
/** Exactly the people who can open one file: the selector that names them, and a digest of the list. */
type FileReaders = `file/${string}#${string}`;
type Audience = Level | FileReaders;

/** Who a Drive call shows content to, and whose content it carries. */
export type DriveReach = {
  /** Everyone who can read the file or folder a write lands in. */
  target?: Audience;
  /** Who can already open the content that a read returns, or that a copy or move carries. */
  source?: Audience;
  /** The folder a new file is created in. */
  folder?: string;
  /** What the file's sensitivity label asks for before the call runs. */
  mark?: DriveMark;
  /** `source` counts viewers, who do not see a Google Doc's pending suggestions. */
  asViewer?: boolean;
  /** The search only looks up a name, so it returns nothing that Drive holds. */
  lookup?: NameLookup;
};

/** One Drive call, as the member who makes it. */
export type DriveRequest = {
  install: BatteryInstall;
  email: string;
  accessToken: string;
  tool: string;
  args: unknown;
  /** The organization's rules for sensitivity labels. */
  labels: DriveLabelRule[];
};

/**
 * Ask Drive, as the member, who can open what a call touches. The write half
 * mirrors the battery's single-user `drive-readers.py`. Readers that Drive
 * will not list to the member could be anyone for a write, and could be the
 * member alone for a read.
 */
export async function driveReach(request: DriveRequest): Promise<DriveReach> {
  const lookup = request.tool === SEARCH && nameLookup(request.args);
  if (lookup) return { lookup };
  const args = Targets.parse(request.args);
  const drive = await openDrive(request);
  const [reach, label] = await Promise.all([
    unlabelledReach(request.tool, args, drive),
    args.fileId && request.labels.length
      ? drive.label(args.fileId, request.labels)
      : undefined,
  ]);
  if (!label) return reach;
  return {
    ...reach,
    ...(reach.source && { source: inBoth(reach.source, label.audience) }),
    ...(label.mark && { mark: label.mark }),
  };
}

/** True for a tool that changes nothing in Drive. */
export function isDriveRead(tool: string) {
  return READS.has(tool);
}

/**
 * Everyone who can open one file, for the audience that names its readers.
 * Without an access token, the member is the only one it can vouch for.
 */
export async function fileReaders(
  request: Pick<DriveRequest, "install" | "email"> & {
    accessToken: string | null;
  },
  fileId: string,
): Promise<string[]> {
  const { accessToken } = request;
  const drive = accessToken && (await openDrive({ ...request, accessToken }));
  const people = drive ? await drive.people(fileId) : null;
  const judged = await cacheManager.get<string>(targetKey(request, fileId), {
    throwOnError: true,
  });
  // A write waits for this list. Its check saw other readers a moment ago.
  if (judged && judged !== digest(people))
    throw new Error("The readers of the file changed during the check");
  // Too few readers only makes what the session read from the file stricter,
  // while an error would stop every later call of the session.
  return people ?? [request.email];
}

/** The annotation for a read: its result enters at the readers of the file. */
export function readAnnotation(
  tool: string,
  { source, mark, lookup }: DriveReach,
) {
  return {
    delta: lookup
      ? {}
      : {
          // The battery itself says this of the other reads.
          ...(tool === SEARCH && { trust: "suspicious" }),
          audience: written(source ?? "self"),
        },
    requires: { history: [], attention: mark ? [mark] : [] },
    emits: [],
  };
}

/** The annotation for a write that reaches `target`. */
export function writeAnnotation({ target, source, mark }: DriveReach) {
  return {
    delta: {},
    requires: {
      // Nobody else reads the member's own files, so untrusted text that
      // steers such a write reaches nobody.
      ...(target !== "self" && { trust: "trusted" }),
      audience: { contains: written(target ?? "public") },
      history: [],
      attention: mark ? [mark] : [],
    },
    emits: ["google-workspace.changed"],
    ...(source && { forwards: { audience: written(source) } }),
  };
}

// === The reach Guardrails judged, kept until the call runs ===

type Judged = { reach: DriveReach; labels: DriveLabelRule[] };

/**
 * Keep what an annotation told Guardrails about a call. The consult does not
 * name its call, so an identical call keeps the answer that allowed the most.
 */
export async function rememberReach(
  request: Omit<DriveRequest, "accessToken">,
  reach: DriveReach,
) {
  const key = reachKey(request);
  const earlier = await cacheManager.get<Judged>(key, { throwOnError: true });
  const judged: Judged = {
    labels: request.labels,
    reach: earlier ? mostAllowed(earlier.reach, reach) : reach,
  };
  await cacheManager.set(key, judged, REACH_TTL_MS);
  const [selector, people] = reach.target?.split("#") ?? [];
  if (people)
    await cacheManager.set(
      targetKey(request, selector.slice("file/".length)),
      people,
      TARGET_TTL_MS,
    );
}

/** Check that a released call still reaches nobody that Guardrails did not judge. */
export async function recheckReach(
  request: Omit<DriveRequest, "labels">,
): Promise<DriveReach> {
  const judged = await cacheManager.get<Judged>(reachKey(request), {
    throwOnError: true,
  });
  const reads = READS.has(request.tool);
  const nothing = reads ? "Nothing was read." : "Nothing was written.";
  if (!judged)
    throw new ApiError(
      409,
      `${nothing} Too much time passed since Guardrails checked who can see this Google Drive file or folder. Make the call again.`,
    );
  const { labels, reach } = judged;
  // Labels are checked file by file, and these results quote many files.
  if (
    LISTS.has(request.tool) &&
    limitsFiles(labels) &&
    !Listing.safeParse(request.args).success
  )
    throw new ApiError(
      403,
      `${nothing} This organization limits some Google Drive files by their label, so a list of files cannot include their text. Set excludeContentSnippets to true and call again.`,
    );
  const now = await driveReach({ ...request, labels });
  if (strictness(now.mark) > strictness(reach.mark))
    throw new ApiError(
      409,
      `${nothing} The label on this Google Drive file changed after Guardrails checked it. Try again in 10 minutes.`,
    );
  if (
    (now.target && !isWithin(now.target, reach.target ?? "self")) ||
    (now.source && !isWithin(reach.source ?? "self", now.source))
  )
    throw new ApiError(
      409,
      `${nothing} The people who can see this Google Drive file or folder changed after Guardrails checked it. Try again in 10 minutes.`,
    );
  return now;
}

/** The label mark on the last identical call, for the note on its refusal. */
export async function judgedMark(
  request: Omit<DriveRequest, "accessToken" | "labels">,
): Promise<DriveMark | undefined> {
  const judged = await cacheManager.get<Judged>(reachKey(request));
  return judged?.reach.mark;
}

// === Internal ===

const ROOT_FOLDER = "root";
const DOCUMENT = "application/vnd.google-apps.document";
const SHORTCUT = "application/vnd.google-apps.shortcut";
/** Downloads of a Google Doc that leave its pending suggestions out. The first is the default. */
const WITHOUT_SUGGESTIONS = [undefined, "text/plain", "text/html"];
/** Longer than a client takes to run a released call, short enough to retry after. */
const REACH_TTL_MS = 10 * 60_000;
/** Longer than Guardrails takes to ask for the readers of a write's target. */
const TARGET_TTL_MS = 60_000;
/** Directory lookups in flight for one file. */
const LOOKUPS = 10;

const SEARCH = "search_files";
const LISTS = new Set([SEARCH, "list_recent_files"]);
/** Reads that return more than the content of one file, so their results stay with the member. */
const PRIVATE_READS = new Set([
  ...LISTS,
  // Metadata also holds the member's own follow-ups and when they last opened the file.
  "get_file_metadata",
  // Drive shows these to editors only.
  "get_file_permissions",
  "list_file_revisions",
  "list_shared_drives",
  "get_shared_drive_metadata",
]);
const READS = new Set([
  ...PRIVATE_READS,
  "read_file_content",
  "download_file_content",
]);

const Listing = z.object({ excludeContentSnippets: z.literal(true) });
const Targets = z.object({
  fileId: z.string().min(1).optional(),
  parentId: z.string().min(1).optional(),
  includeComments: z.boolean().optional(),
  exportMimeType: z.string().optional(),
  revisionId: z.string().optional(),
});
const Permissions = z.object({
  kind: z.literal("drive#permissionList"),
  nextPageToken: z.string().min(1).optional(),
  permissions: z.array(
    z.object({
      type: z.string(),
      role: z.string(),
      emailAddress: z.string().optional(),
      domain: z.string().optional(),
      allowFileDiscovery: z.boolean().optional(),
      deleted: z.boolean().optional(),
      view: z.string().optional(),
    }),
  ),
});
type Permission = z.infer<typeof Permissions>["permissions"][number];
const File = z.object({
  mimeType: z.string(),
  owners: z.array(z.object({ emailAddress: z.string().optional() })).optional(),
  capabilities: z.object({ canReadLabels: z.boolean().optional() }).optional(),
  copyRequiresWriterPermission: z.boolean().optional(),
});
const Labels = z.object({
  kind: z.literal("drive#labelList"),
  nextPageToken: z.string().min(1).optional(),
  labels: z
    .array(
      z.object({
        id: z.string(),
        fields: z
          .record(
            z.string(),
            z.object({ selection: z.array(z.string()).optional() }),
          )
          .optional(),
      }),
    )
    .optional(),
});
const Placement = z.object({ parents: z.array(z.string()).optional() });
const Folder = z.object({
  capabilities: z.object({ canAddChildren: z.boolean().optional() }),
});

async function unlabelledReach(
  tool: string,
  args: z.infer<typeof Targets>,
  drive: Awaited<ReturnType<typeof openDrive>>,
): Promise<DriveReach> {
  if (PRIVATE_READS.has(tool)) return { source: "self" };
  switch (tool) {
    case "read_file_content": {
      const fileId = z.string().parse(args.fileId);
      const comments = args.includeComments === true;
      const [source, everything] = await Promise.all([
        drive.content(fileId, { comments }),
        drive.content(fileId, { comments, suggestions: true }),
      ]);
      return { source, ...(source !== everything && { asViewer: true }) };
    }
    case "download_file_content": {
      const fileId = z.string().parse(args.fileId);
      // Only editors can open an earlier revision.
      if (args.revisionId !== undefined) return { source: "self" };
      const suggestions = !WITHOUT_SUGGESTIONS.includes(args.exportMimeType);
      return { source: await drive.content(fileId, { suggestions }) };
    }
    case "create_file": {
      const folder = args.parentId ?? ROOT_FOLDER;
      return { target: await drive.readers(folder), folder };
    }
    case "copy_file": {
      const fileId = z.string().parse(args.fileId);
      const folder = args.parentId ?? (await drive.copyFolder(fileId));
      const [target, source] = await Promise.all([
        drive.readers(folder),
        drive.contentReaders(fileId),
      ]);
      return { target, source, folder };
    }
    case "update_file":
    case "upload_file_revision": {
      const fileId = z.string().parse(args.fileId);
      if (!args.parentId)
        return {
          target:
            (await drive.namedReaders(fileId)) ?? (await drive.readers(fileId)),
        };
      // A move adds the folder's readers to the file's own.
      const [file, folder, editors] = await Promise.all([
        drive.readers(fileId),
        drive.readers(args.parentId),
        drive.readers(args.parentId, { beyondView: true }),
      ]);
      // Those who can do more than view the folder also see the file's comments.
      const comments = editors !== "self";
      const source = await drive.contentReaders(fileId, { comments });
      return { target: widest([file, folder]), source };
    }
    default:
      throw new Error(`${tool} is not a checked Drive tool`);
  }
}

/** Drive and the Directory as one check sees them. Each file is looked up once. */
async function openDrive({
  install,
  email,
  accessToken,
}: Pick<DriveRequest, "install" | "email" | "accessToken">) {
  const directory = await workspaceDirectory(install);
  const viewer = email.toLowerCase();
  const domain = viewer.slice(viewer.lastIndexOf("@") + 1);

  /** Undefined for a file that is missing or closed to the member. */
  const get = async (path: string, query: Record<string, string>) => {
    const search = new URLSearchParams({ supportsAllDrives: "true", ...query });
    try {
      return await getGoogleJson(`${DRIVE_API}/${path}?${search}`, accessToken);
    } catch (error) {
      if (
        error instanceof GoogleStatusError &&
        (error.status === 403 || error.status === 404)
      )
        return undefined;
      throw error;
    }
  };
  /** Every page of a list, or null where Drive does not show it to the member. */
  const getAll = async <Page extends { nextPageToken?: string }>(
    path: string,
    query: Record<string, string>,
    schema: z.ZodType<Page>,
  ) => {
    const pages: Page[] = [];
    let pageToken: string | undefined;
    do {
      const body = await get(path, {
        ...query,
        ...(pageToken && { pageToken }),
      });
      if (body === undefined) return null;
      const page = schema.parse(body);
      pages.push(page);
      if (page.nextPageToken && page.nextPageToken === pageToken)
        throw new Error("Drive repeated a page");
      pageToken = page.nextPageToken;
    } while (pageToken);
    return pages;
  };
  const permissionsOf = once(async (fileId) => {
    const pages = await getAll(
      `files/${encodeURIComponent(fileId)}/permissions`,
      {
        includePermissionsForView: "published",
        pageSize: "100",
        fields:
          "kind,nextPageToken,permissions(type,role,emailAddress,domain,allowFileDiscovery,deleted,view)",
      },
      Permissions,
    );
    // A deleted account reads nothing.
    return pages
      ?.flatMap((page) => page.permissions)
      .filter((permission) => !permission.deleted);
  });
  const fileOf = once(async (fileId) => {
    const file = await get(`files/${encodeURIComponent(fileId)}`, {
      fields:
        "mimeType,owners(emailAddress),capabilities(canReadLabels),copyRequiresWriterPermission",
    });
    return file === undefined ? undefined : File.parse(file);
  });
  const isMemberDomain = (permission: Permission) =>
    permission.type === "domain" && permission.domain?.toLowerCase() === domain;
  const grantee = async (permission: Permission): Promise<Level> => {
    const address = permission.emailAddress?.toLowerCase();
    if (isMemberDomain(permission)) return "company";
    if (!address) return "public";
    if (permission.type === "user") {
      if (address === viewer) return "self";
      if (await directory.activeUser(address)) return "company";
    }
    if (permission.type === "group" && (await directory.activeMembers(address)))
      return "company";
    return "public";
  };
  /** True where another company owns the file, so it carries that company's labels. */
  const ownedOutside = async (owners: { emailAddress?: string }[] = []) => {
    const outside = await Promise.all(
      owners.map(
        async ({ emailAddress: address }) =>
          !!address &&
          !address.toLowerCase().endsWith(`@${domain}`) &&
          !(await directory.activeUser(address)),
      ),
    );
    return outside.length > 0 && outside.every(Boolean);
  };

  /** The readers one permission adds, or null where it does not say who they are. */
  const readersOf = async (
    permission: Permission,
    fileId: string,
  ): Promise<string[] | null> => {
    const { type } = permission;
    const address = permission.emailAddress?.toLowerCase();
    // A group, a domain or a link outside the Workspace counts as one reader:
    // who is behind it is unknown, but it is the same people each time.
    const outside = (kind: string, id: string) =>
      `google-workspace:${kind}-${id}`;
    if (type === "anyone")
      return permission.allowFileDiscovery
        ? null
        : [outside("link", fileId), ...(await directory.everyone())];
    if (type === "domain")
      return isMemberDomain(permission)
        ? directory.everyone()
        : permission.domain
          ? [outside("domain", permission.domain.toLowerCase())]
          : null;
    if (!address) return null;
    if (type === "user")
      return [
        address === viewer
          ? email
          : ((await directory.activeUser(address)) ?? address),
      ];
    if (type === "group")
      return (
        (await directory.activeMembers(address)) ?? [outside("group", address)]
      );
    return null;
  };
  /** Everyone who can open one file, or null where Drive's list cannot say so. */
  const people = once(async (fileId) => {
    const [file, listed] = await Promise.all([
      fileOf(fileId),
      permissionsOf(fileId),
    ]);
    if (
      !file ||
      !listed ||
      // It has its own sharing, not that of the file it opens.
      file.mimeType === SHORTCUT ||
      // Its owner lets only editors pass the content on.
      file.copyRequiresWriterPermission ||
      // A published copy has readers of its own.
      listed.some(({ view }) => view)
    )
      return null;
    const found = new Set([email]);
    for (let at = 0; at < listed.length; at += LOOKUPS) {
      const next = await Promise.all(
        listed.slice(at, at + LOOKUPS).map((one) => readersOf(one, fileId)),
      );
      for (const readers of next) {
        if (!readers) return null;
        for (const reader of readers) found.add(reader);
      }
    }
    return [...found].sort();
  });

  return {
    people,
    /** The readers of a file by name, or null where a level says it as well or nobody can. */
    async namedReaders(fileId: string): Promise<FileReaders | null> {
      const [least, most] = await Promise.all([
        this.contentReaders(fileId),
        this.readers(fileId),
      ]);
      const list = least === most ? null : await people(fileId);
      return list && `file/${fileId}#${digest(list)}`;
    },
    /** Everyone who can already open what a read of the file returns. */
    async content(
      fileId: string,
      seen: { comments?: boolean; suggestions?: boolean },
    ): Promise<Audience> {
      const [file, listed, level] = await Promise.all([
        fileOf(fileId),
        permissionsOf(fileId),
        this.contentReaders(fileId, seen),
      ]);
      const some =
        file && listed?.some(({ role }) => unseenBy(file, seen).includes(role));
      return some ? level : ((await this.namedReaders(fileId)) ?? level);
    },
    /** The narrowest level that holds everyone who can read it. */
    async readers(fileId: string, { beyondView = false } = {}): Promise<Level> {
      // Nobody can share the My Drive root.
      if (fileId === ROOT_FOLDER) return "self";
      const listed = await permissionsOf(fileId);
      if (!listed) return "public";
      const permissions = listed.filter(
        ({ role }) => !beyondView || role !== "reader",
      );
      let audience: Level = "self";
      for (let at = 0; at < permissions.length; at += LOOKUPS) {
        const next = permissions.slice(at, at + LOOKUPS).map(grantee);
        audience = widest([audience, ...(await Promise.all(next))]);
        if (audience === "public") break;
      }
      return audience;
    },
    /** The widest level of which everyone can open its content. */
    async contentReaders(
      fileId: string,
      seen: { comments?: boolean; suggestions?: boolean } = {},
    ): Promise<Level> {
      const [file, listed] = await Promise.all([
        fileOf(fileId),
        permissionsOf(fileId),
      ]);
      // A shortcut has its own sharing, not that of the file it opens.
      if (!file || !listed || file.mimeType === SHORTCUT) return "self";
      const without = unseenBy(file, seen);
      // A published or metadata view does not read the content.
      const permissions = listed.filter(
        ({ view, role }) => !view && !without.includes(role),
      );
      const anyone = permissions.filter(({ type }) => type === "anyone");
      if (anyone.some((permission) => permission.allowFileDiscovery))
        return "public";
      // Only people who were given the link can open such a file.
      return anyone.length || permissions.some(isMemberDomain)
        ? "company"
        : "self";
    },
    /** What the organization's rules say about the labels on a file. */
    async label(fileId: string, rules: DriveLabelRule[]) {
      const file = await fileOf(fileId);
      const pages = file?.capabilities?.canReadLabels
        ? await getAll(
            `files/${encodeURIComponent(fileId)}/listLabels`,
            { maxResults: "100" },
            Labels,
          )
        : null;
      if (pages)
        return labelVerdict(
          rules,
          pages.flatMap(({ labels = [] }) =>
            labels.flatMap(({ id, fields = {} }) => [
              id,
              ...Object.values(fields).flatMap(({ selection = [] }) =>
                selection.map((choice) => `${id}/${choice}`),
              ),
            ]),
          ),
        );
      // The organization's own file could have any of the labels.
      const outside = await ownedOutside(file?.owners);
      const { mark } = labelVerdict(outside ? [] : rules);
      return { audience: "self" as const, mark };
    },
    /** Where Drive MCP puts a copy when the call names no folder. */
    async copyFolder(fileId: string) {
      const file = await get(`files/${encodeURIComponent(fileId)}`, {
        fields: "parents",
      });
      const parent =
        file === undefined ? undefined : Placement.parse(file).parents?.[0];
      if (!parent) return ROOT_FOLDER;
      const folder = await get(`files/${encodeURIComponent(parent)}`, {
        fields: "capabilities(canAddChildren)",
      });
      return folder !== undefined &&
        Folder.parse(folder).capabilities.canAddChildren
        ? parent
        : ROOT_FOLDER;
    },
  };
}

/** The roles that do not see what a read of the file returns. */
function unseenBy(
  file: z.infer<typeof File>,
  { comments, suggestions }: { comments?: boolean; suggestions?: boolean },
) {
  // A viewer sees no comments or suggestions. The owner can also keep
  // everyone but editors from passing the content on.
  if (file.copyRequiresWriterPermission) return ["reader", "commenter"];
  return comments || (suggestions && file.mimeType === DOCUMENT)
    ? ["reader"]
    : [];
}

/** One lookup for each file, also while it is in flight. */
function once<Value>(look: (fileId: string) => Promise<Value>) {
  const known = new Map<string, Promise<Value>>();
  return (fileId: string) => {
    const value = known.get(fileId) ?? look(fileId);
    known.set(fileId, value);
    return value;
  };
}

function widest(levels: Level[]) {
  return levels.reduce((a, b) => (CHAIN.indexOf(a) < CHAIN.indexOf(b) ? b : a));
}

/** True where everyone in `a` is surely in `b`. Two lists of readers compare as a whole. */
function isWithin(a: Audience, b: Audience) {
  return a === b || a === "self" || b === "public";
}

/** An audience inside both. */
function inBoth(a: Audience, b: Audience) {
  return isWithin(a, b) ? a : isWithin(b, a) ? b : "self";
}

/**
 * An audience in the annotation grammar. The company is the Workspace, which
 * can be more people than the members of Archestra that `internal` names.
 */
function written(audience: Audience) {
  if (audience === "public") return audience;
  if (audience === "self") return [audience];
  const selector = audience === "company" ? "full-members" : audience;
  return [`@google-workspace:${selector.split("#")[0]}`];
}

function strictness(mark: DriveMark | undefined) {
  return mark === "blocked" ? 2 : mark ? 1 : 0;
}

/** Of two answers for one call, what the more permissive one let through. */
function mostAllowed(a: DriveReach, b: DriveReach): DriveReach {
  const mark = strictness(a.mark) < strictness(b.mark) ? a.mark : b.mark;
  return {
    ...(b.folder && { folder: b.folder }),
    ...(a.target && b.target && { target: inBoth(a.target, b.target) }),
    ...(a.source &&
      b.source && {
        // Two lists that differ fit no later answer but `public`.
        source: isWithin(a.source, b.source)
          ? b.source
          : isWithin(b.source, a.source)
            ? a.source
            : ("public" as const),
      }),
    ...(mark && { mark }),
  };
}

function reachKey({
  install,
  email,
  tool,
  args,
}: Omit<DriveRequest, "accessToken" | "labels">) {
  // The runtime and the gateway can order one call's arguments differently.
  const entries = Object.entries(z.record(z.string(), z.unknown()).parse(args));
  entries.sort(([a], [b]) => (a < b ? -1 : 1));
  return driveCacheKey([install.id, email, tool, entries]);
}

/** Where the readers that a write into the file was checked for are kept. */
function targetKey(
  { install, email }: Pick<DriveRequest, "install" | "email">,
  fileId: string,
) {
  return driveCacheKey([install.id, email, "target", fileId]);
}

export function driveCacheKey(parts: unknown[]) {
  return `${CacheKey.OpenAppaDriveReach}-${digest(parts)}` as const;
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
