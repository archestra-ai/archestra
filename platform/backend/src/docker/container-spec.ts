import { parseMemoryQuantity } from "@/k8s/agent-runtime/memory-kill";
import {
  type InstallValues,
  interpolateArguments,
  resolveContainerEnvironment,
  rewriteLocalhostUrl,
} from "@/k8s/mcp-server-runtime/container-environment";
import type { InternalMcpCatalog } from "@/types";
import type { resolveMcpServerResources } from "@/utils/mcp-server-resources";

/** Marks what belongs to this Archestra, so cleanup touches nothing else. */
export const DOCKER_LABELS = {
  /** The Archestra install that created the object. */
  install: "io.archestra.install",
  /** The server's id, or the catalog item's when its installs share it. */
  workload: "io.archestra.workload",
  serverName: "io.archestra.server-name",
  /** "open" or "closed". */
  egress: "io.archestra.egress",
  /** On a network of servers that may reach the outside: whose servers. */
  environment: "io.archestra.environment",
  /** The port an HTTP server listens on inside the container. */
  httpPort: "io.archestra.http-port",
  /** The host port it is published on when Archestra runs outside Docker. */
  loopbackPort: "io.archestra.loopback-port",
} as const;

export type EgressMode = "open" | "closed";

/** Everything the engine needs to create one server's container. */
export function buildContainerSpec(params: {
  image: string;
  catalogItem: InternalMcpCatalog;
  installValues: InstallValues;
  secretData: Record<string, string> | undefined;
  resources: ReturnType<typeof resolveMcpServerResources>;
  labels: Record<string, string>;
  network: string;
  /** Set when Archestra runs outside Docker and must reach an HTTP server. */
  loopbackPort: number | undefined;
  /** Then a URL of a service on this machine means the host. */
  isArchestraOnHost: boolean;
}): { body: object; secretFiles: Array<{ key: string; value: string }> } {
  const { catalogItem, installValues, labels } = params;
  const { localConfig } = catalogItem;
  const { variables, secretFiles } = resolveContainerEnvironment({
    catalogItem,
    ...installValues,
  });
  const secret = (name: string) => {
    const value = params.secretData?.[name];
    if (value === undefined) throw new Error(`The secret ${name} has no value`);
    return value;
  };
  const { requests, limits } = params.resources;
  const memory = parseMemory(limits.memory);
  const httpPort = labels[DOCKER_LABELS.httpPort];
  const portKey = httpPort && `${httpPort}/tcp`;

  return {
    secretFiles: secretFiles.map(({ key }) => ({ key, value: secret(key) })),
    body: {
      Image: params.image,
      Labels: labels,
      Env: variables.map((variable) =>
        variable.kind === "secret"
          ? `${variable.name}=${secret(variable.name)}`
          : `${variable.name}=${
              params.isArchestraOnHost
                ? rewriteLocalhostUrl(variable.value)
                : variable.value
            }`,
      ),
      ...(localConfig?.command && { Entrypoint: [localConfig.command] }),
      Cmd: interpolateArguments(localConfig?.arguments ?? [], installValues),
      // A stdio server reads stdin for as long as it runs. StdinOnce would
      // close it when the first client leaves, and end the server.
      OpenStdin: !httpPort,
      StdinOnce: false,
      Tty: false,
      StopTimeout: STOP_GRACE_SECONDS,
      ...(portKey && { ExposedPorts: { [portKey]: {} } }),
      HostConfig: {
        // Back after a crash and after Docker restarts.
        RestartPolicy: { Name: "unless-stopped" },
        NetworkMode: params.network,
        // Docker Desktop knows this name by itself, Linux does not.
        ...(params.isArchestraOnHost && {
          ExtraHosts: ["host.docker.internal:host-gateway"],
        }),
        Memory: memory,
        // The same number means no swap on top.
        MemorySwap: memory,
        MemoryReservation: Math.min(parseMemory(requests.memory), memory),
        ...(limits.cpu && { NanoCpus: parseCpu(limits.cpu) }),
        Privileged: false,
        SecurityOpt: ["no-new-privileges"],
        LogConfig: {
          Type: "json-file",
          Config: { "max-size": "10m", "max-file": "3" },
        },
        ...(portKey &&
          params.loopbackPort && {
            PortBindings: {
              [portKey]: [
                { HostIp: "127.0.0.1", HostPort: String(params.loopbackPort) },
              ],
            },
          }),
      },
    },
  };
}

export const STOP_GRACE_SECONDS = 5;

/** A short form of the install's id, for names that two installs would share. */
export function shortInstallId(installId: string): string {
  return installId.slice(0, 8);
}

/**
 * A container name that is also a host name, so at most 63 characters. The
 * server's name makes it readable. The install is in it because built-in
 * servers have the same id in every install.
 */
export function buildContainerName(params: {
  serverName: string;
  /** Undefined until Docker was reached: nothing has a name there yet. */
  installId: string | undefined;
  workloadId: string;
}): string {
  const { serverName, installId, workloadId } = params;
  const id = installId
    ? `${shortInstallId(installId)}-${workloadId}`
    : workloadId;
  const readable = serverName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 63 - "mcp--".length - id.length)
    .replace(/-$/, "");
  return readable ? `mcp-${readable}-${id}` : `mcp-${id}`;
}

/**
 * A tar archive that unpacks into /secrets/<key>, readable for whatever user
 * the image runs as.
 */
export function packSecretFiles(
  files: Array<{ key: string; value: string }>,
): Buffer {
  const entries = [tarEntry({ name: "secrets/", mode: 0o755, type: "5" })];
  for (const { key, value } of files) {
    // The key becomes a file name, and must not lead anywhere else.
    if (!/^[\w.-]{1,90}$/.test(key) || /^\.+$/.test(key)) {
      throw new Error(`The secret ${key} cannot be delivered as a file`);
    }
    const data = Buffer.from(value);
    entries.push(
      tarEntry({ name: `secrets/${key}`, mode: 0o444, type: "0", data }),
    );
  }
  return Buffer.concat([...entries, Buffer.alloc(TAR_BLOCK * 2)]);
}

/** @public — exported for testability */
export function parseCpu(quantity: string): number {
  const match = quantity.match(/^(\d+(?:\.\d+)?)(m?)$/);
  if (!match) throw new Error(`"${quantity}" is not an amount of CPU`);
  return Math.floor(Number(match[1]) * (match[2] ? 1e6 : 1e9));
}

// =============================================================================
// Internal helpers
// =============================================================================

const TAR_BLOCK = 512;

function parseMemory(quantity: string): number {
  const bytes = parseMemoryQuantity(quantity);
  if (!bytes) throw new Error(`"${quantity}" is not an amount of memory`);
  return bytes;
}

function tarEntry({
  name,
  mode,
  type,
  data = Buffer.alloc(0),
}: {
  name: string;
  mode: number;
  type: "0" | "5";
  data?: Buffer;
}): Buffer {
  const header = Buffer.alloc(TAR_BLOCK);
  const octal = (value: number, length: number) =>
    `${value.toString(8).padStart(length - 1, "0")}\0`;
  header.write(name, 0);
  header.write(octal(mode, 8), 100);
  header.write(octal(0, 8), 108); // owner
  header.write(octal(0, 8), 116); // group
  header.write(octal(data.length, 12), 124);
  header.write(octal(0, 12), 136); // modified
  header.write(" ".repeat(8), 148); // the checksum counts itself as spaces
  header.write(type, 156);
  header.write("ustar\x0000", 257);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148);
  const padding = (TAR_BLOCK - (data.length % TAR_BLOCK)) % TAR_BLOCK;
  return Buffer.concat([header, data, Buffer.alloc(padding)]);
}
