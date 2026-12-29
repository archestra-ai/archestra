import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough, type Writable } from "node:stream";

/**
 * A small client for the parts of the Docker Engine API that running MCP
 * servers needs. Reaches the engine over a unix socket or TCP, with or without
 * TLS, as DOCKER_HOST says.
 */
export class DockerClient {
  constructor(private readonly endpoint: DockerEndpoint) {}

  /** Where the engine is, for messages and for telling two engines apart. */
  get address(): string {
    return this.endpoint.address;
  }

  /** Whether the engine runs on this machine, as far as the address tells. */
  get isLocal(): boolean {
    const { socketPath, host } = this.endpoint.connect;
    return Boolean(socketPath) || /^(localhost|127\.|::1$)/.test(host ?? "");
  }

  async version(): Promise<{ Version: string; ApiVersion: string }> {
    return this.json({ method: "GET", path: "/version", versioned: false });
  }

  // === Containers ===

  async createContainer(name: string, body: object): Promise<{ Id: string }> {
    return this.json({
      method: "POST",
      path: "/containers/create",
      query: { name },
      body,
    });
  }

  /** Undefined when there is no such container. */
  async inspectContainer(
    idOrName: string,
  ): Promise<DockerContainer | undefined> {
    return this.found({
      method: "GET",
      path: `/containers/${encodeURIComponent(idOrName)}/json`,
    });
  }

  /** Stopped containers are included. */
  async listContainers(labels: string[]): Promise<DockerContainerSummary[]> {
    return this.json({
      method: "GET",
      path: "/containers/json",
      query: { all: "1", filters: JSON.stringify({ label: labels }) },
    });
  }

  async startContainer(id: string): Promise<void> {
    await this.send({ method: "POST", path: `/containers/${id}/start` });
  }

  /** Does nothing when the container is gone or not running. */
  async stopContainer(id: string, graceSeconds: number): Promise<void> {
    await this.found({
      method: "POST",
      path: `/containers/${id}/stop`,
      query: { t: String(graceSeconds) },
      timeoutMs: graceSeconds * 1000 + CALL_TIMEOUT_MS,
    });
  }

  /** Kills the container if it runs. Does nothing when it is gone. */
  async removeContainer(id: string): Promise<void> {
    try {
      await this.found({
        method: "DELETE",
        path: `/containers/${id}`,
        query: { force: "1", v: "1" },
      });
    } catch (error) {
      // Another caller is removing it at this moment.
      if (!(error instanceof DockerApiError) || error.status !== 409) {
        throw error;
      }
    }
  }

  /** Unpacks a tar archive into a directory of a created container. */
  async putArchive(id: string, directory: string, tar: Buffer): Promise<void> {
    await this.send({
      method: "PUT",
      path: `/containers/${id}/archive`,
      query: { path: directory, noOverwriteDirNonDir: "1" },
      raw: { type: "application/x-tar", data: tar },
    });
  }

  /** The end of the container's output, stdout and stderr together. */
  async readLogs(id: string, lines: number): Promise<string> {
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk));
    await this.streamLogs(id, {
      lines,
      follow: false,
      output,
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    return Buffer.concat(chunks).toString("utf8");
  }

  /** Resolves when the logs end or the signal aborts. */
  async streamLogs(
    id: string,
    params: {
      /** Only the last lines. All of them when missing. */
      lines?: number;
      /** Only what was written after this engine time. */
      since?: string;
      follow: boolean;
      output: Writable;
      signal?: AbortSignal;
    },
  ): Promise<void> {
    const response = await this.open({
      method: "GET",
      path: `/containers/${id}/logs`,
      query: {
        stdout: "1",
        stderr: "1",
        tail: String(params.lines ?? "all"),
        ...(params.since && { since: params.since }),
        follow: params.follow ? "1" : "0",
      },
      signal: params.signal,
    });
    const demux = new DockerFrameReader((_channel, payload) => {
      if (!params.output.write(payload)) {
        response.pause();
        params.output.once("drain", () => response.resume());
      }
    });
    await consume(response, (chunk) => demux.append(chunk), params.signal);
  }

  /** Attaches to stdin and stdout. Closing it leaves the server running. */
  async attach(id: string): Promise<DockerStream> {
    return this.hijack({
      method: "POST",
      path: `/containers/${id}/attach`,
      query: { stream: "1", stdin: "1", stdout: "1", stderr: "0" },
    });
  }

  // === Commands inside a container ===

  async createExec(id: string, command: string[]): Promise<string> {
    const { Id } = await this.json<{ Id: string }>({
      method: "POST",
      path: `/containers/${id}/exec`,
      body: {
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Tty: true,
        Cmd: command,
      },
    });
    return Id;
  }

  /** The command runs in a terminal, so its output is not split in frames. */
  async startExec(execId: string): Promise<DockerStream> {
    return this.hijack({
      method: "POST",
      path: `/exec/${execId}/start`,
      body: { Detach: false, Tty: true },
    });
  }

  async resizeExec(
    execId: string,
    size: { cols: number; rows: number },
  ): Promise<void> {
    await this.send({
      method: "POST",
      path: `/exec/${execId}/resize`,
      query: { h: String(size.rows), w: String(size.cols) },
    });
  }

  async inspectExec(
    execId: string,
  ): Promise<{ Running: boolean; ExitCode: number | null }> {
    return this.json({ method: "GET", path: `/exec/${execId}/json` });
  }

  // === Images ===

  async inspectImage(reference: string): Promise<DockerImage | undefined> {
    return this.found({
      method: "GET",
      path: `/images/${encodeURIComponent(reference)}/json`,
    });
  }

  /** Resolves once the image is present; rejects with the engine's reason. */
  async pullImage(params: {
    reference: string;
    auth?: DockerRegistryAuth;
    signal?: AbortSignal;
  }): Promise<void> {
    const response = await this.open({
      method: "POST",
      path: "/images/create",
      query: splitImageReference(params.reference),
      headers: params.auth && {
        "X-Registry-Auth": Buffer.from(JSON.stringify(params.auth)).toString(
          "base64url",
        ),
      },
      signal: params.signal,
      headersTimeoutMs: PULL_IDLE_TIMEOUT_MS,
    });
    // The engine answers 200 before it pulls, and reports a failure as a line
    // of the body.
    let failure: string | undefined;
    let rest = "";
    const read = (line: string) => {
      if (!line.trim()) return;
      const { error } = JSON.parse(line) as { error?: string };
      failure ??= error;
    };
    response.setTimeout(PULL_IDLE_TIMEOUT_MS, () =>
      response.destroy(
        new Error(`No progress for ${PULL_IDLE_TIMEOUT_MS / 60_000} minutes`),
      ),
    );
    response.setEncoding("utf8");
    await consume(
      response,
      (chunk) => {
        const lines = (rest + String(chunk)).split("\n");
        rest = lines.pop() ?? "";
        lines.forEach(read);
      },
      params.signal,
    );
    read(rest);
    if (failure) throw new Error(failure);
  }

  // === Networks ===

  async createNetwork(body: object): Promise<{ Id: string }> {
    return this.json({ method: "POST", path: "/networks/create", body });
  }

  async inspectNetwork(idOrName: string): Promise<DockerNetwork | undefined> {
    return this.found({
      method: "GET",
      path: `/networks/${encodeURIComponent(idOrName)}`,
    });
  }

  async listNetworks(labels: string[]): Promise<DockerNetwork[]> {
    return this.json({
      method: "GET",
      path: "/networks",
      query: { filters: JSON.stringify({ label: labels }) },
    });
  }

  /** Does nothing when the network is gone. */
  async removeNetwork(id: string): Promise<void> {
    await this.found({ method: "DELETE", path: `/networks/${id}` });
  }

  async connectNetwork(id: string, containerId: string): Promise<void> {
    await this.send({
      method: "POST",
      path: `/networks/${id}/connect`,
      body: { Container: containerId },
    });
  }

  async disconnectNetwork(id: string, containerId: string): Promise<void> {
    await this.found({
      method: "POST",
      path: `/networks/${id}/disconnect`,
      body: { Container: containerId, Force: true },
    });
  }

  // === Events ===

  /** Resolves when the engine ends the stream; rejects when it breaks. */
  async watchEvents(params: {
    filters: Record<string, string[]>;
    onOpen: () => void;
    onEvent: () => void;
    signal: AbortSignal;
  }): Promise<void> {
    const response = await this.open({
      method: "GET",
      path: "/events",
      query: { filters: JSON.stringify(params.filters) },
      signal: params.signal,
    });
    params.onOpen();
    await consume(response, () => params.onEvent(), params.signal);
  }

  // === Requests ===

  private async json<T>(request: DockerRequest): Promise<T> {
    return JSON.parse(await this.send(request)) as T;
  }

  /** Undefined on 404, and on an empty answer. */
  private async found<T>(request: DockerRequest): Promise<T | undefined> {
    try {
      const body = await this.send(request);
      return body ? (JSON.parse(body) as T) : undefined;
    } catch (error) {
      if (isDockerNotFoundError(error)) return undefined;
      throw error;
    }
  }

  /** A whole call, bounded from the first byte sent to the last received. */
  private async send(request: DockerRequest): Promise<string> {
    const timeoutMs = request.timeoutMs ?? CALL_TIMEOUT_MS;
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      return await readBody(await this.open({ ...request, signal }));
    } catch (error) {
      if (!signal.aborted) throw error;
      throw new Error(
        `Docker at ${this.address} did not answer ${request.method} ${request.path} within ${timeoutMs / 1000} s`,
      );
    }
  }

  /** Resolves with a successful response whose body is still unread. */
  private open(request: DockerRequest): Promise<http.IncomingMessage> {
    return new Promise((resolve, reject) => {
      const call = this.start(request);
      const timer = setTimeout(
        () => call.destroy(new Error(this.unansweredMessage)),
        request.headersTimeoutMs ?? CALL_TIMEOUT_MS,
      );
      call.on("error", (error) => {
        clearTimeout(timer);
        reject(this.explain(error));
      });
      call.on("response", (response) => {
        if (isSuccess(response.statusCode)) {
          clearTimeout(timer);
          resolve(response);
          return;
        }
        // The reason is part of the answer, so the timer covers it too.
        toApiError(response)
          .then(reject, (error) => reject(this.explain(error)))
          .finally(() => clearTimeout(timer));
      });
    });
  }

  /** Turns the connection into a raw two-way stream. */
  private hijack(request: DockerRequest): Promise<DockerStream> {
    return new Promise((resolve, reject) => {
      const call = this.start({
        ...request,
        headers: { Connection: "Upgrade", Upgrade: "tcp" },
      });
      const timer = setTimeout(
        () => call.destroy(new Error(this.unansweredMessage)),
        CALL_TIMEOUT_MS,
      );
      call.on("error", (error) => {
        clearTimeout(timer);
        reject(this.explain(error));
      });
      call.on("response", (response) => {
        toApiError(response)
          .then(reject, (error) => reject(this.explain(error)))
          .finally(() => clearTimeout(timer));
      });
      call.on("upgrade", (_response, socket, head) => {
        clearTimeout(timer);
        // A break before the caller listens must not end the process.
        socket.on("error", () => {});
        // Idle for hours is normal here.
        (socket as Socket).setTimeout(0);
        resolve({ socket: socket as Socket, head });
      });
    });
  }

  private start(request: DockerRequest): http.ClientRequest {
    const url = new URL(
      (request.versioned === false ? "" : `/${API_VERSION}`) + request.path,
      "http://docker",
    );
    for (const [key, value] of Object.entries(request.query ?? {})) {
      url.searchParams.set(key, value);
    }
    const body = request.raw?.data ?? jsonBody(request.body);
    const options: https.RequestOptions = {
      ...this.endpoint.connect,
      method: request.method,
      path: url.pathname + url.search,
      signal: request.signal,
      // Streams live as long as their connection, and calls are rare.
      agent: false,
      headers: {
        // A socket has no host name. Over TCP it is the engine's own, which
        // Node also checks the certificate against.
        ...("socketPath" in this.endpoint.connect && { Host: "docker" }),
        ...request.headers,
        ...(body && {
          "Content-Type": request.raw?.type ?? "application/json",
          "Content-Length": body.length,
        }),
      },
    };
    const call = this.endpoint.tls
      ? https.request(options)
      : http.request(options);
    call.end(body);
    return call;
  }

  private explain(error: Error): Error {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "EACCES" || code === "EPERM") {
      return new Error(
        `Archestra may not open the Docker socket ${this.address}. Run it with the group that owns the socket.`,
        { cause: error },
      );
    }
    if (code === "ENOENT" || code === "ECONNREFUSED") {
      return new Error(
        `Docker does not answer at ${this.address}. Check that it runs and that DOCKER_HOST is right.`,
        { cause: error },
      );
    }
    return error;
  }

  private get unansweredMessage(): string {
    return `Docker at ${this.address} did not answer in time`;
  }
}

/** The engine DOCKER_HOST and its TLS variables point at, as for the CLI. */
export function resolveDockerEndpoint(
  env: Record<string, string | undefined>,
): DockerEndpoint {
  const host = env.DOCKER_HOST?.trim() || DEFAULT_DOCKER_HOST;
  const unixPath = host.match(/^unix:\/\/(\/.+)$/)?.[1];
  if (unixPath) {
    return { address: host, tls: false, connect: { socketPath: unixPath } };
  }
  const url = URL.canParse(host) ? new URL(host) : undefined;
  if (url?.protocol !== "tcp:" || !url.hostname) {
    throw new Error(
      `DOCKER_HOST=${host} is not supported. Use unix:///path/to/docker.sock or tcp://host:port.`,
    );
  }
  const tls = Boolean(env.DOCKER_TLS_VERIFY || env.DOCKER_CERT_PATH);
  // Node keeps the brackets of an IPv6 address, which a socket must not get.
  const hostname = url.hostname.replace(/^\[(.*)\]$/, "$1");
  return {
    address: host,
    tls,
    connect: {
      host: hostname,
      port: Number(url.port) || (tls ? 2376 : 2375),
      ...(tls &&
        readCertificates(
          env.DOCKER_CERT_PATH || path.join(os.homedir(), ".docker"),
        )),
    },
  };
}

export class DockerApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "DockerApiError";
  }
}

export function isDockerNotFoundError(error: unknown): boolean {
  return error instanceof DockerApiError && error.status === 404;
}

/**
 * Splits the engine's framed output into its channels: 1 is stdout, 2 is
 * stderr. Payload is passed on as it arrives, so a frame is never buffered.
 */
export class DockerFrameReader {
  private header = Buffer.alloc(0);
  private channel = 0;
  private left = 0;

  constructor(
    private readonly onPayload: (channel: number, payload: Buffer) => void,
  ) {}

  append(chunk: Buffer): void {
    let data = chunk;
    while (data.length > 0) {
      if (this.left === 0) {
        const missing = FRAME_HEADER_BYTES - this.header.length;
        this.header = Buffer.concat([this.header, data.subarray(0, missing)]);
        data = data.subarray(missing);
        if (this.header.length < FRAME_HEADER_BYTES) return;
        this.channel = this.header[0];
        this.left = this.header.readUInt32BE(4);
        this.header = Buffer.alloc(0);
        continue;
      }
      const payload = data.subarray(0, this.left);
      this.left -= payload.length;
      data = data.subarray(payload.length);
      this.onPayload(this.channel, payload);
    }
  }
}

/** A raw connection to a container, with bytes that came with the handshake. */
export interface DockerStream {
  socket: Socket;
  head: Buffer;
}

export interface DockerEndpoint {
  address: string;
  tls: boolean;
  connect: https.RequestOptions;
}

export type DockerRegistryAuth = {
  username: string;
  password: string;
  serveraddress: string;
};

export type DockerContainer = {
  Id: string;
  Name: string;
  Created: string;
  /** The image id the container was created from. */
  Image: string;
  RestartCount: number;
  State: {
    Status: string;
    Running: boolean;
    Restarting: boolean;
    OOMKilled: boolean;
    ExitCode: number;
    Error: string;
    StartedAt: string;
    FinishedAt: string;
  };
  Config: {
    Image: string;
    Labels: Record<string, string> | null;
    Hostname: string;
  };
  HostConfig: {
    NetworkMode: string;
    PortBindings: Record<
      string,
      Array<{ HostIp: string; HostPort: string }>
    > | null;
  };
  NetworkSettings: {
    Networks: Record<string, { NetworkID: string; IPAddress: string }>;
  };
};

export type DockerContainerSummary = {
  Id: string;
  Names: string[];
  Created: number;
  State: string;
  Labels: Record<string, string>;
};

export type DockerImage = {
  Id: string;
  RepoDigests: string[] | null;
};

export type DockerNetwork = {
  Id: string;
  Name: string;
  Driver: string;
  Internal: boolean;
  Labels: Record<string, string> | null;
  Options: Record<string, string> | null;
  Containers?: Record<string, { Name: string }>;
};

// =============================================================================
// Internal helpers
// =============================================================================

type DockerRequest = {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: object;
  raw?: { type: string; data: Buffer };
  signal?: AbortSignal;
  versioned?: false;
  timeoutMs?: number;
  headersTimeoutMs?: number;
};

const DEFAULT_DOCKER_HOST = "unix:///var/run/docker.sock";
// Docker 25, the oldest engine current releases still accept clients of.
const API_VERSION = "v1.44";
const CALL_TIMEOUT_MS = 30_000;
const PULL_IDLE_TIMEOUT_MS = 5 * 60_000;
const FRAME_HEADER_BYTES = 8;

function jsonBody(body: object | undefined): Buffer | undefined {
  return body && Buffer.from(JSON.stringify(body));
}

function isSuccess(status: number | undefined): boolean {
  // 304: the container is already started or stopped.
  return (
    status !== undefined && ((status >= 200 && status < 300) || status === 304)
  );
}

async function readBody(response: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function toApiError(
  response: http.IncomingMessage,
): Promise<DockerApiError> {
  const body = await readBody(response);
  let message = body.trim();
  try {
    message = (JSON.parse(body) as { message?: string }).message ?? message;
  } catch {
    // Not the engine's usual JSON; its text is all there is.
  }
  const status = response.statusCode ?? 0;
  return new DockerApiError(status, message || `Docker answered ${status}`);
}

/** Reads to the end. An abort by the caller ends it quietly. */
function consume(
  response: http.IncomingMessage,
  onData: (chunk: Buffer) => void,
  signal: AbortSignal | undefined,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const settle = (error?: Error | null) =>
      error && !signal?.aborted ? reject(error) : resolve();
    response.on("data", (chunk: Buffer) => {
      try {
        onData(chunk);
      } catch (error) {
        response.destroy(error as Error);
      }
    });
    response.on("end", () => settle());
    response.on("error", settle);
    response.on("close", () =>
      settle(
        response.complete ? null : new Error("Docker closed the connection"),
      ),
    );
  });
}

/** `/images/create` takes the tag apart from the name; no tag means all. */
function splitImageReference(reference: string): {
  fromImage: string;
  tag: string;
} {
  const digest = reference.indexOf("@");
  if (digest !== -1) {
    return {
      fromImage: reference.slice(0, digest).replace(/:[^:/]+$/, ""),
      tag: reference.slice(digest + 1),
    };
  }
  const tag = reference.match(/:([^:/]+)$/);
  return tag
    ? { fromImage: reference.slice(0, tag.index), tag: tag[1] }
    : { fromImage: reference, tag: "latest" };
}

function readCertificates(directory: string) {
  const read = (name: string) => {
    const file = path.join(directory, name);
    try {
      return fs.readFileSync(file);
    } catch (error) {
      throw new Error(
        `Docker is set to use TLS, but ${file} cannot be read: ${(error as Error).message}`,
      );
    }
  };
  return {
    ca: read("ca.pem"),
    cert: read("cert.pem"),
    key: read("key.pem"),
  };
}
