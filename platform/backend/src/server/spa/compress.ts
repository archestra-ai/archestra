import { promisify } from "node:util";
import {
  brotliCompress,
  brotliCompressSync,
  constants,
  gzip,
  gzipSync,
} from "node:zlib";

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/** Below this a compressed body saves less than its headers cost. */
const MIN_BYTES = 1024;

export type ContentEncoding = "br" | "gzip";

/**
 * A text body compressed for the request, in the best encoding its
 * `Accept-Encoding` allows: Brotli, else gzip, else as it is. Brotli runs at a
 * low quality: the body is made per request, and at this setting it already
 * beats gzip in size while costing a few milliseconds per megabyte.
 */
export async function compressText(
  body: string,
  acceptEncoding: string | string[] | undefined,
): Promise<{ body: string | Buffer; encoding: ContentEncoding | null }> {
  const encoding =
    Buffer.byteLength(body) < MIN_BYTES
      ? null
      : preferredEncoding(acceptEncoding);
  if (encoding === "br") {
    return { encoding, body: await brotli(body, brotliOptions(body)) };
  }
  if (encoding === "gzip") {
    return { encoding, body: await gzipAsync(body, GZIP_OPTIONS) };
  }
  return { encoding: null, body };
}

/**
 * `compressText` without leaving the event loop, for a caller that cannot
 * wait: a Fastify `onSend` hook has to answer in the same tick (see
 * `api-compression.ts`). A body over `maxBytes` is returned as it is, so the
 * time spent here stays bounded.
 */
export function compressTextSync(
  body: string,
  acceptEncoding: string | string[] | undefined,
  maxBytes: number,
): { body: string | Buffer; encoding: ContentEncoding | null } {
  const bytes = Buffer.byteLength(body);
  const encoding =
    bytes < MIN_BYTES || bytes > maxBytes
      ? null
      : preferredEncoding(acceptEncoding);
  if (encoding === "br") {
    return { encoding, body: brotliCompressSync(body, brotliOptions(body)) };
  }
  if (encoding === "gzip") {
    return { encoding, body: gzipSync(body, GZIP_OPTIONS) };
  }
  return { encoding: null, body };
}

const GZIP_OPTIONS = { level: 6 };

function brotliOptions(body: string) {
  return {
    params: {
      [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
      [constants.BROTLI_PARAM_QUALITY]: 4,
      [constants.BROTLI_PARAM_SIZE_HINT]: Buffer.byteLength(body),
    },
  };
}

/**
 * The encoding to answer with: Brotli when accepted, else gzip. An encoding
 * the header lists with `q=0` is refused, and `*` stands for any not listed.
 *
 * @public — exported for testability
 */
export function preferredEncoding(
  acceptEncoding: string | string[] | undefined,
): ContentEncoding | null {
  const header = Array.isArray(acceptEncoding)
    ? acceptEncoding.join(",")
    : (acceptEncoding ?? "");
  const accepted = new Map<string, boolean>();
  for (const part of header.split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (!name) continue;
    const q = params
      .map((param) => param.trim())
      .find((param) => param.startsWith("q="));
    accepted.set(name, q === undefined || Number(q.slice(2)) > 0);
  }
  for (const encoding of ["br", "gzip"] as const) {
    if (accepted.get(encoding) ?? accepted.get("*")) return encoding;
  }
  return null;
}
