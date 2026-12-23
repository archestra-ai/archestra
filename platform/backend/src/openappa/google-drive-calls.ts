// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

import { z } from "zod";
import { cacheManager } from "@/cache-manager";
import { ApiError } from "@/types";
import type { NameLookup } from "./google-drive-lookup";
import {
  DRIVE_API,
  driveCacheKey,
  type DriveRequest,
} from "./google-drive-reach";
import { getGoogleJson, isClosed } from "./google-workspace-directory";

// === Calls the host makes through the Drive API, in place of Drive MCP ===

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
function driveReceipt(answer: unknown): DriveAnswer {
  return success(Receipt.catch({}).parse(answer));
}

// === One session does not save over a change that it has not seen ===

/** A Drive call and the session that makes it. */
type SessionRequest = Omit<DriveRequest, "labels"> & { sessionId: string };

/**
 * Note which version of a file a session reads. This runs before the read, so
 * a change in between counts as not seen.
 */
export async function noteVersionRead(request: SessionRequest) {
  if (!CONTENT_READS.has(request.tool)) return;
  const { revisionId } = Read.parse(request.args);
  if (revisionId) {
    // An older version does not show what changed since the last read.
    if (!(await seenVersion(request))) await noteVersion(request, revisionId);
    return;
  }
  const version = await latestVersion(request).catch((error) => {
    // Drive MCP says better what is wrong with a file that the member cannot open.
    if (isClosed(error)) return undefined;
    throw error;
  });
  await noteVersion(request, version);
}

/**
 * Refuse a new text that is based on an older one. It replaces the whole file,
 * and Drive MCP compares versions only when Claude passes an etag.
 */
export async function requireVersionSeen(request: SessionRequest) {
  if (request.tool !== NEW_TEXT) return;
  const seen = await seenVersion(request);
  if (seen && seen !== (await latestVersion(request)))
    throw new ApiError(
      409,
      "Nothing was written. This Google Drive file changed after you read it. Read it again, and make your change in the new text.",
    );
}

/** The receipt of a write. The session has seen the version that it saved. */
export async function receiptOfWrite(
  request: SessionRequest,
  answer: unknown,
): Promise<DriveAnswer> {
  const receipt = driveReceipt(answer);
  const version = receipt.structuredContent?.id;
  if (request.tool === NEW_TEXT && typeof version === "string")
    // Without the note, the next save asks for a new read. This one is done.
    await noteVersion(request, version).catch(() => {});
  return receipt;
}

/**
 * Create or copy a file as Drive MCP does, except that the Workspace's default
 * sharing for new files is turned off. Drive MCP has no argument for that, so
 * a "private" file could open to the whole company. Never throws: a caller
 * must not repeat a write that may have happened.
 */
export async function createPrivately(
  params: Pick<DriveRequest, "tool" | "args" | "accessToken"> & {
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
    // After its own error, Google can have saved the file.
    if (response.status >= 500 || response.status === 408)
      throw new Error(`Drive answered ${response.status}`);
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

/**
 * Read a Google Doc as the people who can only view it see it. Drive MCP's own
 * answer mixes in pending suggestions, which only commenters and editors see.
 */
export async function readAsViewer(
  params: Pick<DriveRequest, "args" | "accessToken"> & { signal?: AbortSignal },
): Promise<DriveAnswer> {
  const { fileId } = Read.parse(params.args);
  const file = `${DRIVE_API}/files/${encodeURIComponent(fileId)}`;
  const get = driveReader(params);
  try {
    const [named, exported] = await Promise.all([
      get(`${file}?supportsAllDrives=true&fields=name,webViewLink`),
      get(`${file}/export?mimeType=text/plain`),
    ]);
    const { name, webViewLink } = Named.parse(await named.json());
    const answer = {
      fileContent: await exported.text(),
      title: name,
      viewUrl: webViewLink,
    };
    return success(answer);
  } catch {
    return failure("Google Drive did not return this document. Try again.");
  }
}

/**
 * Look one file up by its name and return its ID, and nothing else that Drive
 * holds: the policy lets the answer into a session that anyone may read.
 */
export async function findByName(
  { query, name }: NameLookup,
  params: Pick<DriveRequest, "accessToken"> & { signal?: AbortSignal },
): Promise<DriveAnswer> {
  const search = new URLSearchParams({
    q: query,
    // What the member made, opened or was given, shared drives included.
    corpora: "user",
    includeItemsFromAllDrives: "true",
    supportsAllDrives: "true",
    pageSize: "100",
    fields:
      "nextPageToken,incompleteSearch,files(id,name,ownedByMe,viewedByMe)",
  });
  try {
    const response = await driveReader(params)(`${DRIVE_API}/files?${search}`);
    const page = Matches.parse(await response.json());
    // Anyone can share a file under a name that the member uses. Claude would
    // then write to that person, so the member must know the file already.
    const known = page.files.filter(
      (file) => file.ownedByMe || file.viewedByMe,
    );
    const exact = known.filter((file) => file.name.toLowerCase() === name);
    const [file, ...others] = exact.length === 1 ? exact : known;
    if (others.length || page.nextPageToken || page.incompleteSearch)
      return failure(
        "More than one file can have this name, and a lookup returns only one. Look up the full name with title = '...'. If that does not settle it, ask the user for the file's link. A search for the text of files lists them all, but it limits this session to the user.",
      );
    return success({ files: file ? [{ id: file.id }] : [] });
  } catch {
    return failure("Google Drive did not answer the lookup. Try again.");
  }
}

// === Internal ===

const Matches = z.object({
  files: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string(),
      ownedByMe: z.boolean().optional(),
      viewedByMe: z.boolean().optional(),
    }),
  ),
  nextPageToken: z.string().optional(),
  incompleteSearch: z.boolean().optional(),
});
const READ_TIMEOUT_MS = 30_000;
const Read = z.object({
  fileId: z.string().min(1),
  revisionId: z.string().optional(),
});
const Named = z.object({
  name: z.string(),
  webViewLink: z.string().optional(),
});

const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const CREATE_TIMEOUT_MS = 30_000;

// Only values that say nothing about what the file holds.
const Receipt = z.object({
  id: z.string().optional(),
  viewUrl: z.string().optional(),
  etag: z.string().optional(),
  fileEtag: z.string().optional(),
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
class InvalidWrite extends Error {}

const NEW_TEXT = "upload_file_revision";
const CONTENT_READS = new Set(["read_file_content", "download_file_content"]);
/** Longer than most sessions work on one file. */
const VERSION_TTL_MS = 24 * 60 * 60_000;
const Version = z.object({ headRevisionId: z.string().optional() });

/** Undefined for a Google Doc, whose text Drive MCP cannot replace. */
async function latestVersion({ args, accessToken }: SessionRequest) {
  const { fileId } = Read.parse(args);
  const path = `files/${encodeURIComponent(fileId)}`;
  const query = "fields=headRevisionId&supportsAllDrives=true";
  const file = await getGoogleJson(
    `${DRIVE_API}/${path}?${query}`,
    accessToken,
  );
  return Version.parse(file).headRevisionId;
}

function seenVersion(request: SessionRequest) {
  return cacheManager.get<string>(versionKey(request), { throwOnError: true });
}

async function noteVersion(
  request: SessionRequest,
  version: string | undefined,
) {
  if (version)
    await cacheManager.set(versionKey(request), version, VERSION_TTL_MS);
}

function versionKey({ install, email, sessionId, args }: SessionRequest) {
  const { fileId } = Read.parse(args);
  return driveCacheKey([install.id, email, "version", sessionId, fileId]);
}

/** Reads from Drive as the member, all within one time limit. */
function driveReader({
  accessToken,
  signal,
}: Pick<DriveRequest, "accessToken"> & { signal?: AbortSignal }) {
  const timeout = AbortSignal.timeout(READ_TIMEOUT_MS);
  return async (url: string) => {
    const response = await fetch(url, {
      redirect: "error",
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) throw new Error(`Drive answered ${response.status}`);
    return response;
  };
}

function success(answer: Record<string, unknown>): DriveAnswer {
  return {
    isError: false,
    content: [{ type: "text", text: JSON.stringify(answer) }],
    structuredContent: answer,
  };
}

function failure(text: string): DriveAnswer {
  return { isError: true, content: [{ type: "text", text }] };
}

function copyRequest({ fileId, title }: z.infer<typeof Copy>, folder: string) {
  return {
    url: `${DRIVE_API}/files/${encodeURIComponent(fileId)}/copy`,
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
      url: `${DRIVE_API}/files`,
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
