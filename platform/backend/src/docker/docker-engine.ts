import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import logger from "@/logging";
import { DOCKER_LABELS, shortInstallId } from "./container-spec";
import {
  DockerApiError,
  DockerClient,
  type DockerContainer,
  type DockerNetwork,
  resolveDockerEndpoint,
} from "./docker-client";

/**
 * The Docker engine as this Archestra uses it: where Archestra itself runs,
 * the networks its servers are on, and the host ports it hands out.
 */
export class DockerEngine {
  readonly client: DockerClient;
  /** Known once connected. */
  installId?: string;
  private connection?: Promise<EngineConnection>;
  private readonly ports = new Map<string, number>();

  constructor(
    /** Names this install on the engine, so another one's objects stay out. */
    readonly readInstallId: () => Promise<string>,
    client = new DockerClient(resolveDockerEndpoint(process.env)),
  ) {
    this.client = client;
  }

  /** Reads the engine once. A failed read is tried again by the next caller. */
  connect(): Promise<EngineConnection> {
    this.connection ??= this.readConnection().catch((error) => {
      this.connection = undefined;
      throw error;
    });
    return this.connection;
  }

  /** The labels that find this install's objects. */
  async ownLabels(extra: Record<string, string> = {}): Promise<string[]> {
    const { installId } = await this.connect();
    return Object.entries({ [DOCKER_LABELS.install]: installId, ...extra }).map(
      ([key, value]) => `${key}=${value}`,
    );
  }

  /**
   * The network of an environment's servers that may reach the outside. Docker
   * keeps networks apart, so they do not reach another environment's servers.
   */
  async openNetwork(environmentId: string | null): Promise<DockerNetwork> {
    const { installId } = await this.connect();
    const environment = environmentLabel(environmentId);
    return this.ensureNetwork({
      Name: `archestra-mcp-${shortInstallId(installId)}-env-${environment}`,
      Labels: {
        [DOCKER_LABELS.install]: installId,
        [DOCKER_LABELS.egress]: "open",
        [DOCKER_LABELS.environment]: environment,
      },
    });
  }

  /** Removes an environment's network, unless a server still uses it. */
  async removeOpenNetwork(networkId: string): Promise<void> {
    const network = await this.client.inspectNetwork(networkId);
    const members = Object.keys(network?.Containers ?? {});
    const servers = new Set(
      (await this.client.listContainers(await this.ownLabels())).map(
        ({ Id }) => Id,
      ),
    );
    if (members.some((member) => servers.has(member))) return;
    // Whoever is left is Archestra, once for each of its replicas.
    for (const member of members) {
      await this.client.disconnectNetwork(networkId, member);
    }
    await this.client.removeNetwork(networkId);
  }

  /**
   * A network with one server on it and no way out: no route to the internet,
   * the host, or another server.
   */
  async closedNetwork(workloadId: string): Promise<DockerNetwork> {
    const { installId, apiVersion } = await this.connect();
    if (!isAtLeast(apiVersion, ISOLATED_NETWORK_API_VERSION)) {
      throw new Error(
        "Turning egress off needs Docker 28 or newer. Update Docker, or set egress to unrestricted.",
      );
    }
    const network = await this.ensureNetwork({
      Name: `archestra-mcp-${shortInstallId(installId)}-${workloadId}`,
      Labels: {
        [DOCKER_LABELS.install]: installId,
        [DOCKER_LABELS.egress]: "closed",
        [DOCKER_LABELS.workload]: workloadId,
      },
      Internal: true,
      // Without this the host still answers on the network's gateway address.
      Options: { [GATEWAY_MODE_OPTION]: "isolated" },
    });
    if (!isClosedNetwork(network)) {
      throw new Error(
        `The Docker network ${network.Name} lets traffic out. Remove it and restart the server.`,
      );
    }
    return network;
  }

  async removeClosedNetworks(
    workloadId: string,
    runFenced: <T>(mutation: () => Promise<T>) => Promise<T> = (mutation) =>
      mutation(),
  ): Promise<void> {
    const networks = await this.client.listNetworks(
      await this.ownLabels({
        [DOCKER_LABELS.egress]: "closed",
        [DOCKER_LABELS.workload]: workloadId,
      }),
    );
    for (const { Id } of networks) {
      await runFenced(async () => {
        // The server is gone, so whoever is left is Archestra itself.
        const network = await this.client.inspectNetwork(Id);
        for (const member of Object.keys(network?.Containers ?? {})) {
          await this.client.disconnectNetwork(Id, member);
        }
        await this.client.removeNetwork(Id);
      });
    }
  }

  /** Puts Archestra's own container on a network, to reach the server there. */
  async join(networkId: string): Promise<void> {
    const { selfId } = await this.connect();
    if (!selfId) return;
    const self = await this.client.inspectContainer(selfId);
    const joined = Object.values(self?.NetworkSettings.Networks ?? {}).some(
      ({ NetworkID }) => NetworkID === networkId,
    );
    if (joined) return;
    try {
      await this.client.connectNetwork(networkId, selfId);
    } catch (error) {
      // Another start joined it at this moment.
      if (!isAlreadyConnected(error)) throw error;
    }
  }

  /**
   * The host port a server's container is published on when Archestra runs
   * outside Docker. It stays with the server for good, so a client that still
   * holds an old address never lands on another server.
   */
  async loopbackPort(workloadId: string): Promise<number> {
    for (const { Labels } of await this.client.listContainers(
      await this.ownLabels(),
    )) {
      const port = Number(Labels[DOCKER_LABELS.loopbackPort]);
      const owner = Labels[DOCKER_LABELS.workload];
      if (port && owner && !this.ports.has(owner)) this.ports.set(owner, port);
    }
    const known = this.ports.get(workloadId);
    if (known) return known;
    const { first, count } = LOOPBACK_PORTS;
    const start = Math.floor(Math.random() * count);
    for (let step = 0; step < count; step++) {
      const port = first + ((start + step) % count);
      if ([...this.ports.values()].includes(port)) continue;
      // Taken before the check, so a parallel start picks another one.
      this.ports.set(workloadId, port);
      if (await isPortFree(port)) return port;
      this.ports.delete(workloadId);
    }
    throw new Error(
      `No free port between ${first} and ${first + count - 1} for the server`,
    );
  }

  private async readConnection(): Promise<EngineConnection> {
    const { ApiVersion, Version } = await this.client.version();
    if (!isAtLeast(ApiVersion, MINIMUM_API_VERSION)) {
      throw new Error(
        `Docker ${Version} at ${this.client.address} is too old. Archestra needs Docker 25 or newer.`,
      );
    }
    const self = await this.findSelf();
    if (!self && !this.client.isLocal) {
      throw new Error(
        `DOCKER_HOST=${this.client.address} is another machine. Archestra reaches servers on the engine's own host, so run it there.`,
      );
    }
    logger.info(
      {
        docker: this.client.address,
        version: Version,
        archestraContainer: self?.Id.slice(0, 12),
      },
      "Connected to Docker",
    );
    const installId = await this.readInstallId();
    this.installId = installId;
    return { apiVersion: ApiVersion, selfId: self?.Id, installId };
  }

  /**
   * Archestra's own container, or undefined when it runs outside one. Never
   * guesses: a wrong answer would publish servers on the host, or join
   * somebody else's container to their network.
   */
  private async findSelf(): Promise<DockerContainer | undefined> {
    const mounts = await readFile("/proc/self/mountinfo", "utf8").catch(
      () => "",
    );
    const mounted = mounts.match(/\/containers\/([0-9a-f]{64})\//)?.[1];
    if (!mounted && !existsSync("/.dockerenv")) return undefined;

    const self = await this.client.inspectContainer(mounted ?? os.hostname());
    if (!self) {
      throw new Error(
        `Archestra runs in a container that Docker at ${this.client.address} does not have. Mount the socket of the engine that runs Archestra.`,
      );
    }
    if (self.HostConfig.NetworkMode === "host") {
      throw new Error(
        "Archestra's container uses the host network, so it cannot join its servers' network. Start it without --network host.",
      );
    }
    const own = new Set(
      Object.values(os.networkInterfaces())
        .flat()
        .map((address) => address?.address),
    );
    const matches = Object.values(self.NetworkSettings.Networks).some(
      ({ IPAddress }) => IPAddress && own.has(IPAddress),
    );
    if (!matches) {
      throw new Error(
        `Archestra could not confirm which container it runs in: ${self.Name} has other addresses.`,
      );
    }
    return self;
  }

  /** Finds the network with exactly these labels, or creates it. */
  private async ensureNetwork(body: {
    Name: string;
    Labels: Record<string, string>;
    Internal?: boolean;
    Options?: Record<string, string>;
  }): Promise<DockerNetwork> {
    const labels = Object.entries(body.Labels).map(
      ([key, value]) => `${key}=${value}`,
    );
    const find = async () => (await this.client.listNetworks(labels))[0];
    const existing = await find();
    if (existing) return existing;
    try {
      await this.client.createNetwork({ Driver: "bridge", ...body });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/address pools|non-overlapping/i.test(message)) {
        throw new Error(
          `Docker has no free network addresses left. Remove unused networks, or add address ranges under "default-address-pools" in Docker's daemon.json. (${message})`,
        );
      }
      // Another process may have created it at this moment.
      if (!(error instanceof DockerApiError) || error.status !== 409) {
        throw error;
      }
    }
    const created = await find();
    if (!created) {
      throw new Error(
        `A Docker network named ${body.Name} exists, but this Archestra did not create it. Rename or remove it.`,
      );
    }
    return created;
  }
}

export const DEFAULT_ENVIRONMENT = "default";

export function isOpenNetworkOf(
  network: DockerNetwork,
  environmentId: string | null,
): boolean {
  return (
    network.Labels?.[DOCKER_LABELS.environment] ===
    environmentLabel(environmentId)
  );
}

export function isClosedNetwork(network: DockerNetwork): boolean {
  return (
    network.Internal && network.Options?.[GATEWAY_MODE_OPTION] === "isolated"
  );
}

// =============================================================================
// Internal helpers
// =============================================================================

type EngineConnection = {
  apiVersion: string;
  /** Archestra's own container. Undefined when it runs on the host. */
  selfId: string | undefined;
  installId: string;
};

/** Servers without an environment are in Default, which has no id. */
function environmentLabel(environmentId: string | null): string {
  return environmentId ?? DEFAULT_ENVIRONMENT;
}

const MINIMUM_API_VERSION = "1.44";
/** Docker 28. */
const ISOLATED_NETWORK_API_VERSION = "1.48";
const GATEWAY_MODE_OPTION = "com.docker.network.bridge.gateway_mode_ipv4";
/** Below the ranges Docker and the operating system pick ports from. */
const LOOPBACK_PORTS = { first: 20_000, count: 10_000 };

function isAtLeast(version: string, minimum: string): boolean {
  const [major, minor] = version.split(".").map(Number);
  const [minMajor, minMinor] = minimum.split(".").map(Number);
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

function isAlreadyConnected(error: unknown): boolean {
  return (
    error instanceof DockerApiError &&
    /already exists in network/i.test(error.message)
  );
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () =>
      server.close(() => resolve(true)),
    );
  });
}
