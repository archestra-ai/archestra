// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

import { createHash } from "node:crypto";
import { z } from "zod";
import { CacheKey, cacheManager } from "@/cache-manager";
import { ApiError } from "@/types";
import type { BatteryInstall } from "@/types/openappa-batteries";
import {
  GoogleStatusError,
  getGoogleJson,
  workspaceDirectory,
} from "./google-workspace-directory";

/** Audiences from narrowest to widest: the member alone, the Workspace, anyone. */
const CHAIN = ["self", "internal", "public"] as const;
type Audience = (typeof CHAIN)[number];

/** Who a write's result reaches, and where a new file goes. */
export type DriveReach = {
  /** Everyone who can read the file or folder the write lands in. */
  target: Audience;
  /** Who already reads the file whose content Google copies or moves. */
  source?: Audience;
  /** The folder a new file is created in. */
  folder?: string;
};

type DriveWrite = {
  install: BatteryInstall;
  email: string;
  accessToken: string;
  tool: string;
  args: unknown;
};

/**
 * Ask Drive, as the member, who can read what a write lands in. Mirrors the
 * battery's single-user `drive-readers.py`. Readers that Drive will not list
 * to the member could be anyone.
 */
export async function driveReach(write: DriveWrite): Promise<DriveReach> {
  const { tool } = write;
  const args = Targets.parse(write.args);
  const drive = await openDrive(write);
  switch (tool) {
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
      if (!args.parentId) return { target: await drive.readers(fileId) };
      // A move adds the folder's readers to the file's own.
      const [file, folder, source] = await Promise.all([
        drive.readers(fileId),
        drive.readers(args.parentId),
        drive.contentReaders(fileId),
      ]);
      return { target: widest([file, folder]), source };
    }
    default:
      throw new Error(`${tool} is not a checked Drive write`);
  }
}

/** The annotation for a write that reaches `reach`. */
export function writeAnnotation({ target, source }: DriveReach) {
  return {
    delta: {},
    requires: {
      // Nobody else reads the member's own files, so untrusted text that
      // steers such a write reaches nobody.
      ...(target !== "self" && { trust: "trusted" }),
      audience: { contains: written(target) },
      history: [],
      attention: [],
    },
    emits: ["google-workspace.changed"],
    ...(source && { forwards: { audience: written(source) } }),
  };
}

// === The reach Guardrails judged, kept until the call runs ===

/**
 * Keep what an annotation told Guardrails about a write. The consult does not
 * name its call, so an identical write keeps the narrowest answer.
 */
export async function rememberReach(
  write: Omit<DriveWrite, "accessToken">,
  reach: DriveReach,
) {
  const key = reachKey(write);
  const earlier = await cacheManager.get<DriveReach>(key, {
    throwOnError: true,
  });
  await cacheManager.set(
    key,
    earlier && rank(earlier.target) < rank(reach.target) ? earlier : reach,
    REACH_TTL_MS,
  );
}

/** Check that a released write still reaches nobody that Guardrails did not judge. */
export async function recheckReach(write: DriveWrite): Promise<DriveReach> {
  const judged = await cacheManager.get<DriveReach>(reachKey(write), {
    throwOnError: true,
  });
  if (!judged)
    throw new ApiError(
      409,
      "Nothing was written. Too much time passed since Guardrails checked who can see this Google Drive file or folder. Make the call again.",
    );
  const now = await driveReach(write);
  if (
    rank(now.target) > rank(judged.target) ||
    (now.source && rank(now.source) < rank(judged.source ?? "self"))
  )
    throw new ApiError(
      409,
      "Nothing was written. The people who can see this Google Drive file or folder changed after Guardrails checked it. Try again in 10 minutes.",
    );
  return now;
}

// === New files, created through the Drive API ===

/** A tool result for the gateway. */
export type DriveAnswer = {
  isError: boolean;
  content: [{ type: "text"; text: string }];
  structuredContent?: Record<string, unknown>;
};

/**
 * All that a write returns. The policy labels a write's result as if it held
 * no Drive data, and Drive MCP's own answer describes the file. Clients expect
 * structured content, because Drive MCP declares an output schema.
 */
export function driveReceipt(answer: unknown): DriveAnswer {
  const receipt = Receipt.catch({}).parse(answer);
  return {
    isError: false,
    content: [{ type: "text", text: JSON.stringify(receipt) }],
    structuredContent: receipt,
  };
}

/**
 * Create or copy a file as Drive MCP does, except that the Workspace's default
 * sharing for new files is turned off. Drive MCP has no argument for that, so
 * a "private" file could open to the whole company. Never throws: a caller
 * must not repeat a write that may have happened.
 */
export async function createPrivately(
  params: Pick<DriveWrite, "tool" | "args" | "accessToken"> & {
    folder: string;
    signal?: AbortSignal;
  },
): Promise<DriveAnswer> {
  const { tool, accessToken, folder, signal } = params;
  const timeout = AbortSignal.timeout(CREATE_TIMEOUT_MS);
  try {
    const request =
      tool === "copy_file"
        ? copyRequest(Copy.parse(params.args), folder)
        : createRequest(Create.parse(params.args), folder);
    const url = new URL(request.url);
    url.searchParams.set("ignoreDefaultVisibility", "true");
    url.searchParams.set("supportsAllDrives", "true");
    url.searchParams.set("fields", "id,webViewLink");
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": request.contentType,
      },
      body: request.body,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const body: unknown = await response.json();
    if (!response.ok) {
      const refusal = Refusal.safeParse(body);
      return failure(
        `Google Drive refused the call (${response.status}): ${refusal.success ? refusal.data.error.message : "no reason given"}`,
      );
    }
    const file = Created.parse(body);
    return driveReceipt({ id: file.id, viewUrl: file.webViewLink });
  } catch (error) {
    return failure(
      error instanceof InvalidWrite
        ? error.message
        : "Google Drive did not confirm the new file, but it may exist. Check Drive before you try again.",
    );
  }
}

// === Internal ===

const ROOT_FOLDER = "root";
const DRIVE = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const CREATE_TIMEOUT_MS = 30_000;
/** Longer than a client takes to run a released call, short enough to retry after. */
const REACH_TTL_MS = 10 * 60_000;
/** Directory lookups in flight for one file. */
const LOOKUPS = 10;

// Only values that say nothing about what the file holds.
const Receipt = z.object({
  id: z.string().optional(),
  viewUrl: z.string().optional(),
  etag: z.string().optional(),
  fileEtag: z.string().optional(),
});
const Targets = z.object({
  fileId: z.string().min(1).optional(),
  parentId: z.string().min(1).optional(),
});
const Create = z.object({
  title: z.string(),
  contentMimeType: z.string().optional(),
  textContent: z.string().optional(),
  base64Content: z.string().optional(),
  disableConversionToGoogleType: z.boolean().optional(),
});
const Copy = z.object({ fileId: z.string(), title: z.string().optional() });
const Created = z.object({
  id: z.string().min(1),
  webViewLink: z.string().optional(),
});
const Refusal = z.object({ error: z.object({ message: z.string() }) });
const Permissions = z.object({
  kind: z.literal("drive#permissionList"),
  nextPageToken: z.string().min(1).optional(),
  permissions: z.array(
    z.object({
      type: z.string(),
      emailAddress: z.string().optional(),
      domain: z.string().optional(),
      deleted: z.boolean().optional(),
      view: z.string().optional(),
    }),
  ),
});
type Permission = z.infer<typeof Permissions>["permissions"][number];
const Placement = z.object({ parents: z.array(z.string()).optional() });
const Folder = z.object({
  capabilities: z.object({ canAddChildren: z.boolean().optional() }),
});

class InvalidWrite extends Error {}

function failure(text: string): DriveAnswer {
  return { isError: true, content: [{ type: "text", text }] };
}

/** Drive and the Directory as one check sees them. Each file's sharing is read once. */
async function openDrive({
  install,
  email,
  accessToken,
}: Pick<DriveWrite, "install" | "email" | "accessToken">) {
  const directory = await workspaceDirectory(install);
  const viewer = email.toLowerCase();
  const domain = viewer.slice(viewer.lastIndexOf("@") + 1);
  const listed = new Map<string, Promise<Permission[] | null>>();

  /** Undefined for a file that is missing or closed to the member. */
  const get = async (path: string, query: Record<string, string>) => {
    const search = new URLSearchParams({ supportsAllDrives: "true", ...query });
    try {
      return await getGoogleJson(`${DRIVE}/${path}?${search}`, accessToken);
    } catch (error) {
      if (
        error instanceof GoogleStatusError &&
        (error.status === 403 || error.status === 404)
      )
        return undefined;
      throw error;
    }
  };
  const list = async (fileId: string) => {
    const permissions: Permission[] = [];
    let pageToken: string | undefined;
    do {
      const body = await get(
        `files/${encodeURIComponent(fileId)}/permissions`,
        {
          includePermissionsForView: "published",
          pageSize: "100",
          fields:
            "kind,nextPageToken,permissions(type,emailAddress,domain,deleted,view)",
          ...(pageToken && { pageToken }),
        },
      );
      if (body === undefined) return null;
      const page = Permissions.parse(body);
      permissions.push(...page.permissions);
      if (page.nextPageToken && page.nextPageToken === pageToken)
        throw new Error("Drive repeated a page");
      pageToken = page.nextPageToken;
    } while (pageToken);
    // A deleted account reads nothing.
    return permissions.filter((permission) => !permission.deleted);
  };
  const permissionsOf = (fileId: string) => {
    const known = listed.get(fileId) ?? list(fileId);
    listed.set(fileId, known);
    return known;
  };
  const isMemberDomain = (permission: Permission) =>
    permission.type === "domain" && permission.domain?.toLowerCase() === domain;
  const grantee = async (permission: Permission): Promise<Audience> => {
    const address = permission.emailAddress?.toLowerCase();
    if (isMemberDomain(permission)) return "internal";
    if (!address) return "public";
    if (permission.type === "user") {
      if (address === viewer) return "self";
      if (await directory.isActiveUser(address)) return "internal";
    }
    if (
      permission.type === "group" &&
      (await directory.hasOnlyActiveUsers(address))
    )
      return "internal";
    return "public";
  };

  return {
    /** The narrowest audience that holds everyone who can read it. */
    async readers(fileId: string): Promise<Audience> {
      // Nobody can share the My Drive root.
      if (fileId === ROOT_FOLDER) return "self";
      const permissions = await permissionsOf(fileId);
      if (!permissions) return "public";
      let audience: Audience = "self";
      for (let at = 0; at < permissions.length; at += LOOKUPS) {
        const next = permissions.slice(at, at + LOOKUPS).map(grantee);
        audience = widest([audience, ...(await Promise.all(next))]);
        if (audience === "public") break;
      }
      return audience;
    },
    /** The widest audience of which everyone reads its content. */
    async contentReaders(fileId: string): Promise<Audience> {
      // A published or metadata view does not read the content.
      const permissions = ((await permissionsOf(fileId)) ?? []).filter(
        (permission) => !permission.view,
      );
      if (permissions.some(({ type }) => type === "anyone")) return "public";
      return permissions.some(isMemberDomain) ? "internal" : "self";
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

function rank(audience: Audience) {
  return CHAIN.indexOf(audience);
}

function widest(audiences: Audience[]) {
  return audiences.reduce((a, b) => (rank(a) < rank(b) ? b : a));
}

/** An audience in the annotation grammar. */
function written(audience: Audience) {
  return audience === "public" ? audience : [audience];
}

function reachKey({
  install,
  email,
  tool,
  args,
}: Omit<DriveWrite, "accessToken">) {
  // The runtime and the gateway can order one call's arguments differently.
  const entries = Object.entries(z.record(z.string(), z.unknown()).parse(args));
  entries.sort(([a], [b]) => (a < b ? -1 : 1));
  const digest = createHash("sha256")
    .update(JSON.stringify([install.id, email, tool, entries]))
    .digest("hex");
  return `${CacheKey.OpenAppaDriveReach}-${digest}` as const;
}

function copyRequest({ fileId, title }: z.infer<typeof Copy>, folder: string) {
  return {
    url: `${DRIVE}/files/${encodeURIComponent(fileId)}/copy`,
    contentType: "application/json",
    body: JSON.stringify({ ...(title && { name: title }), parents: [folder] }),
  };
}

function createRequest(args: z.infer<typeof Create>, folder: string) {
  const { title, contentMimeType, textContent, base64Content } = args;
  const file = { name: title, parents: [folder] };
  if (textContent !== undefined && base64Content !== undefined)
    throw new InvalidWrite("Set textContent or base64Content, not both.");
  if (textContent === undefined && base64Content === undefined)
    return {
      url: `${DRIVE}/files`,
      contentType: "application/json",
      body: JSON.stringify({ ...file, mimeType: contentMimeType }),
    };
  if (!contentMimeType || !MIME_TYPE.test(contentMimeType))
    throw new InvalidWrite("Set contentMimeType to the type of the content.");
  const converted = args.disableConversionToGoogleType
    ? undefined
    : GOOGLE_TYPES[contentMimeType.split(";")[0].trim().toLowerCase()];
  const content =
    base64Content ?? Buffer.from(textContent ?? "").toString("base64");
  // Base64 cannot contain the boundary's hyphens.
  const boundary = "archestra-drive-upload";
  return {
    url: `${UPLOAD}/files?uploadType=multipart`,
    contentType: `multipart/related; boundary=${boundary}`,
    body: [
      `--${boundary}`,
      "Content-Type: application/json; charset=UTF-8",
      "",
      JSON.stringify({ ...file, mimeType: converted ?? contentMimeType }),
      `--${boundary}`,
      `Content-Type: ${contentMimeType}`,
      "Content-Transfer-Encoding: base64",
      "",
      content,
      `--${boundary}--`,
      "",
    ].join("\r\n"),
  };
}

const MIME_TYPE = /^[\w.+-]+\/[\w.+-]+(?:;[ \w.+="-]*)?$/;
const DOCUMENT = "application/vnd.google-apps.document";
const SPREADSHEET = "application/vnd.google-apps.spreadsheet";
const PRESENTATION = "application/vnd.google-apps.presentation";
const OFFICE = "application/vnd.openxmlformats-officedocument";
/** What Drive MCP converts unless the call turns conversion off. */
const GOOGLE_TYPES: Record<string, string | undefined> = {
  "text/plain": DOCUMENT,
  "text/html": DOCUMENT,
  "text/markdown": DOCUMENT,
  "application/rtf": DOCUMENT,
  "application/msword": DOCUMENT,
  [`${OFFICE}.wordprocessingml.document`]: DOCUMENT,
  "text/csv": SPREADSHEET,
  "text/tab-separated-values": SPREADSHEET,
  "application/vnd.ms-excel": SPREADSHEET,
  [`${OFFICE}.spreadsheetml.sheet`]: SPREADSHEET,
  "application/vnd.ms-powerpoint": PRESENTATION,
  [`${OFFICE}.presentationml.presentation`]: PRESENTATION,
};
