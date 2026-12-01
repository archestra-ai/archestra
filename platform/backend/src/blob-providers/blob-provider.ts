import { randomUUID } from "node:crypto";
import type { BlobProviderType } from "@archestra/shared";

/**
 * A configured object storage destination that features write files to.
 *
 * Each provider type implements {@link putObject} and {@link deleteObject};
 * everything else (key layout, connection tests) is shared here, so a new
 * provider type is one small subclass plus a registry entry
 * (`./registry.ts`). Keys passed in are relative: the provider adds its own
 * configured prefix.
 */
export abstract class BlobProvider {
  /** Which kind of object storage this is. */
  abstract readonly type: BlobProviderType;

  constructor(protected readonly keyPrefix: string) {}

  /** Write (or overwrite) one object; returns its full key and a URI for it. */
  async put(params: {
    key: string;
    body: Buffer | string;
    contentType: string;
  }): Promise<{ key: string; location: string }> {
    const key = this.fullKey(params.key);
    await this.putObject({ ...params, key });
    return { key, location: this.locationOf(key) };
  }

  /**
   * Prove the configuration works the way features use it: write a small
   * object under the provider's prefix and delete it again.
   */
  async testConnection(): Promise<void> {
    const key = this.fullKey(`.archestra-connection-test/${randomUUID()}.txt`);
    const controller = new AbortController();
    const timeout = new ConnectionTestTimeoutError();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(timeout);
        reject(timeout);
      }, 30_000);
    });
    // Credential discovery and SDK retry delays need not observe a request's
    // signal. Bound the whole check as well as cancelling its network calls.
    const check = async () => {
      await this.putObject({
        key,
        body: "Blob provider connection test. Safe to delete.\n",
        contentType: "text/plain",
        signal: controller.signal,
      });
      controller.signal.throwIfAborted();
      await this.deleteObject(key, controller.signal);
    };
    try {
      await Promise.race([check(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * A failure from this provider as one line an admin can act on: what went
   * wrong and, where the provider's code makes it clear, what to change.
   */
  describeError(error: unknown): string {
    return describeBlobProviderError(error, this.address());
  }

  /**
   * A store that could not be talked to at all (no answer, a refused or
   * broken connection, a failed TLS handshake), in plain words that name its
   * host. Null when the store answered, or the failure is something else.
   */
  protected describeUnreachable(error: unknown): string | null {
    return describeUnreachableStore(error, this.address());
  }

  /**
   * An answer that did not come from this kind of store: some other server
   * listens at the address. `kind` completes "but not as …".
   */
  protected describeForeignAnswer(params: {
    kind: string;
    status: number;
  }): string {
    const address = this.address();
    const host = hostOf(address) ?? "The storage endpoint";
    return `${host} answered (HTTP ${params.status}), but not as ${params.kind}. ${CHECK_SETTING[address?.setBy ?? "fixed"]}`;
  }

  /**
   * Where requests go and which setting decides it, so a failure to reach
   * the store can name the host and what to check. Null when the provider
   * type has no single address worth naming.
   */
  protected address(): BlobStoreAddress | null {
    return null;
  }

  /** Write one object at a full key (prefix already applied). */
  protected abstract putObject(params: {
    signal?: AbortSignal;
    key: string;
    body: Buffer | string;
    contentType: string;
  }): Promise<void>;

  /** Delete one object at a full key (prefix already applied). */
  protected abstract deleteObject(
    key: string,
    signal?: AbortSignal,
  ): Promise<void>;

  /** A human-readable URI of an object, e.g. `s3://bucket/key`. */
  protected abstract locationOf(key: string): string;

  private fullKey(key: string): string {
    const relative = key.replace(/^\/+/, "");
    return this.keyPrefix ? `${this.keyPrefix}/${relative}` : relative;
  }
}

/**
 * Where a provider sends its requests, and what an admin changes to send
 * them elsewhere: the endpoint they typed, or the region or storage account
 * name the address is built from. "fixed" when no setting decides it.
 */
export type BlobStoreAddress = {
  url: string;
  setBy: "endpoint" | "region" | "account" | "fixed";
};

/**
 * A provider SDK error as one line, without provider-specific hints. A store
 * that could not be talked to is said in plain words that name `address`'s
 * host, instead of the SDK's own socket, timeout or TLS text.
 */
export function describeBlobProviderError(
  error: unknown,
  address?: BlobStoreAddress | null,
): string {
  const unreachable = describeUnreachableStore(error, address);
  if (unreachable) return unreachable;
  if (error instanceof Error) {
    const e = error as Error & {
      Code?: string;
      $metadata?: { httpStatusCode?: number };
    };
    // A bare "Error" names nothing; an SDK error class or code does.
    const code = e.Code ?? (e.name === "Error" ? null : e.name);
    const status = e.$metadata?.httpStatusCode;
    const message = firstLine(e.message);
    const prefix = [code, status ? `HTTP ${status}` : null]
      .filter(Boolean)
      .join(", ");
    return prefix && !(code && message.startsWith(code))
      ? `${prefix}: ${message}`
      : message;
  }
  return String(error);
}

// === internal ===

function describeUnreachableStore(
  error: unknown,
  address: BlobStoreAddress | null | undefined,
): string | null {
  const failure = connectionFailure(error);
  if (!failure) return null;
  return CONNECTION_FAILURE_MESSAGES[failure]({
    host: hostOf(address) ?? "the storage endpoint",
    setBy: address?.setBy ?? "fixed",
  });
}

class ConnectionTestTimeoutError extends Error {}

type ConnectionFailure =
  | "test_timeout"
  | "timeout"
  | "refused"
  | "no_route"
  | "unknown_host"
  | "closed"
  | "no_answer"
  | "not_https"
  | "certificate_expired"
  | "certificate_other_host"
  | "certificate_untrusted"
  | "not_http";

type SetBy = BlobStoreAddress["setBy"];

/** Socket and TLS error codes of Node, by what they mean for an admin. */
const CONNECTION_FAILURE_BY_CODE: ReadonlyMap<string, ConnectionFailure> =
  new Map([
    ["ETIMEDOUT", "timeout"],
    ["UND_ERR_CONNECT_TIMEOUT", "timeout"],
    ["ECONNREFUSED", "refused"],
    ["EHOSTUNREACH", "no_route"],
    ["ENETUNREACH", "no_route"],
    ["ENOTFOUND", "unknown_host"],
    ["EAI_AGAIN", "unknown_host"],
    ["ECONNRESET", "closed"],
    ["EPIPE", "closed"],
    ["UND_ERR_SOCKET", "closed"],
    // An https:// address whose port speaks plain HTTP (or something else).
    ["EPROTO", "not_https"],
    ["ERR_SSL_WRONG_VERSION_NUMBER", "not_https"],
    ["ERR_SSL_PACKET_LENGTH_TOO_LONG", "not_https"],
    ["CERT_HAS_EXPIRED", "certificate_expired"],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "certificate_other_host"],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", "certificate_untrusted"],
    ["SELF_SIGNED_CERT_IN_CHAIN", "certificate_untrusted"],
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "certificate_untrusted"],
    ["UNABLE_TO_GET_ISSUER_CERT", "certificate_untrusted"],
    ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "certificate_untrusted"],
  ]);

/** What to look at, by the setting that decides where requests go. */
const CHECK_SETTING: Record<SetBy, string> = {
  endpoint: "Check the endpoint.",
  region: "Check the region.",
  account: "Check the storage account name.",
  fixed: "Check the server's network.",
};

/** The same, when the server's own network access is the other suspect. */
const CHECK_SETTING_AND_ACCESS: Record<SetBy, string> = {
  endpoint:
    "Check the endpoint, and that the server is allowed to connect to it.",
  region: "Check the region, and that the server is allowed to connect to it.",
  account:
    "Check the storage account name, and that the server is allowed to connect to it.",
  fixed: "Check that the server is allowed to connect to it.",
};

const CONNECTION_FAILURE_MESSAGES: Record<
  ConnectionFailure,
  (where: { host: string; setBy: SetBy }) => string
> = {
  test_timeout: ({ host, setBy }) =>
    `The connection test for ${host} did not finish in time. ${CHECK_SETTING_AND_ACCESS[setBy]}`,
  timeout: ({ host, setBy }) =>
    `Could not reach ${host}: it did not answer in time. ${CHECK_SETTING_AND_ACCESS[setBy]}`,
  refused: ({ host, setBy }) =>
    `Could not reach ${host}: the connection was refused. ${setBy === "endpoint" ? "Check the endpoint and its port." : CHECK_SETTING_AND_ACCESS[setBy]}`,
  no_route: ({ host, setBy }) =>
    `Could not reach ${host}: the server's network has no route to it. ${CHECK_SETTING_AND_ACCESS[setBy]}`,
  unknown_host: ({ host, setBy }) =>
    `Could not find ${host}. ${setBy === "endpoint" ? "Check the endpoint's host name." : setBy === "fixed" ? "Check that the server can look up host names." : CHECK_SETTING[setBy]}`,
  closed: ({ host, setBy }) =>
    `The connection to ${host} was closed before it answered. ${setBy === "endpoint" ? "Check the endpoint, and whether it expects HTTPS." : "Try again."}`,
  no_answer: ({ host, setBy }) =>
    `${host} accepted the connection but did not answer in time. Try again${setBy === "endpoint" ? ", and check the endpoint if it keeps happening" : ""}.`,
  not_https: ({ host, setBy }) =>
    `Could not open a secure connection to ${host}: it did not answer as an HTTPS server. ${setBy === "endpoint" ? "If it serves plain HTTP, start the endpoint with http://." : "Check whether the server's network intercepts HTTPS."}`,
  certificate_expired: ({ host }) =>
    `Could not open a secure connection to ${host}: its TLS certificate has expired.`,
  certificate_other_host: ({ host, setBy }) =>
    `Could not open a secure connection to ${host}: its TLS certificate was issued for another host name. ${CHECK_SETTING[setBy]}`,
  certificate_untrusted: ({ host }) =>
    `Could not open a secure connection to ${host}: the certificate presented by the storage endpoint has an untrusted issuer.`,
  not_http: ({ host, setBy }) =>
    `${host} did not answer as an HTTP server. ${setBy === "endpoint" ? "Check the endpoint's port, and whether it expects HTTPS." : CHECK_SETTING[setBy]}`,
};

/**
 * Why the store could not be talked to at all, or null when it answered (or
 * the failure is something else). The socket code can sit a few causes deep.
 * The AWS SDK reports its own timeouts as a `TimeoutError`: without a code
 * when the connection was never made, and with one when the store connected
 * and then stayed silent, which is told apart by its message.
 */
function connectionFailure(error: unknown): ConnectionFailure | null {
  if (error instanceof ConnectionTestTimeoutError) return "test_timeout";
  let current: unknown = error;
  for (let depth = 0; current && depth < 4; depth++) {
    const { code, name, message } = current as {
      code?: unknown;
      name?: unknown;
      message?: unknown;
    };
    if (
      name === "TimeoutError" &&
      typeof message === "string" &&
      CONNECTED_BUT_SILENT.test(message)
    ) {
      return "no_answer";
    }
    if (typeof code === "string") {
      const failure = CONNECTION_FAILURE_BY_CODE.get(code);
      if (failure) return failure;
      // Node's HTTP parser: what answered does not speak HTTP.
      if (code.startsWith("HPE_")) return "not_http";
    }
    if (name === "TimeoutError") return "timeout";
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** The AWS SDK's request and idle timeouts, as opposed to its connection one. */
const CONNECTED_BUT_SILENT = /requestTimeout|of inactivity/;

/** `host:port` of an address, or null when there is none to name. */
function hostOf(address: BlobStoreAddress | null | undefined): string | null {
  if (!address) return null;
  try {
    return new URL(address.url).host || null;
  } catch {
    return null;
  }
}

function firstLine(message: string): string {
  return message.split("\n")[0].trim();
}
