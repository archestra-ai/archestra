// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

import { z } from "zod";
import { DRIVE_API, type DriveRequest } from "./google-drive-reach";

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
  const timeout = AbortSignal.timeout(READ_TIMEOUT_MS);
  const get = async (url: string) => {
    const response = await fetch(url, {
      redirect: "error",
      headers: { Authorization: `Bearer ${params.accessToken}` },
      signal: params.signal
        ? AbortSignal.any([params.signal, timeout])
        : timeout,
    });
    if (!response.ok) throw new Error(`Drive answered ${response.status}`);
    return response;
  };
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
    return {
      isError: false,
      content: [{ type: "text", text: JSON.stringify(answer) }],
      structuredContent: answer,
    };
  } catch {
    return failure("Google Drive did not return this document. Try again.");
  }
}

// === Internal ===

const READ_TIMEOUT_MS = 30_000;
const Read = z.object({ fileId: z.string().min(1) });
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
