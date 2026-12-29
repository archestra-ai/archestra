import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import { EnvironmentModel } from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { InternalMcpCatalog, McpServer, NetworkPolicy } from "@/types";
import { DOCKER_LABELS } from "./container-spec";
import { DockerRuntimeBackend } from "./docker-backend";
import { DockerClient, resolveDockerEndpoint } from "./docker-client";

/**
 * Runs against a real engine, with Archestra outside Docker:
 *
 *   ARCHESTRA_TEST_DOCKER_HOST=unix:///var/run/docker.sock \
 *     pnpm vitest run src/docker/docker-backend.engine.test.ts
 *
 * Needs the image node:24-alpine there. Everything created carries the label
 * of the test's own organization, and is removed after each test.
 */
const dockerHost = process.env.ARCHESTRA_TEST_DOCKER_HOST;

describe.skipIf(!dockerHost)("DockerRuntimeBackend on a real engine", () => {
  let backend: DockerRuntimeBackend;
  let client: DockerClient;
  let organizationId: string;
  let install: (params: {
    script: string;
    http?: boolean;
    environmentId?: string;
    environment?: NonNullable<InternalMcpCatalog["localConfig"]>["environment"];
  }) => Promise<{ mcpServer: McpServer; catalogItem: InternalMcpCatalog }>;

  beforeEach(
    async ({ makeOrganization, makeInternalMcpCatalog, makeMcpServer }) => {
      process.env.DOCKER_HOST = dockerHost;
      organizationId = (await makeOrganization()).id;
      backend = new DockerRuntimeBackend({ onWorkloadsChanged: () => {} });
      backend.load();
      client = new DockerClient(resolveDockerEndpoint(process.env));
      install = async ({ script, http, environmentId, environment }) => {
        const catalogItem = (await makeInternalMcpCatalog({
          organizationId,
          environmentId,
          serverType: "local",
          localConfig: {
            dockerImage: IMAGE,
            command: "node",
            arguments: ["-e", EXIT_ON_SIGTERM + script],
            environment,
            ...(http && { transportType: "streamable-http", httpPort: 3000 }),
          },
        })) as InternalMcpCatalog;
        const mcpServer = (await makeMcpServer({
          catalogId: catalogItem.id,
        })) as McpServer;
        return { mcpServer, catalogItem };
      };
    },
  );

  afterEach(async () => {
    const own = [`${DOCKER_LABELS.install}=${organizationId}`];
    for (const { Id } of await client.listContainers(own)) {
      await client.removeContainer(Id);
    }
    for (const { Id } of await client.listNetworks(own)) {
      await client.removeNetwork(Id);
    }
  });

  async function start(
    server: { mcpServer: McpServer; catalogItem: InternalMcpCatalog },
    options: {
      egressMode?: NetworkPolicy["egressMode"];
      secretData?: Record<string, string>;
    } = {},
  ) {
    const workload = await backend.createWorkload({
      ...server,
      placement: "",
      environmentValues: options.secretData,
      effectiveNetworkPolicy: {
        source: "organization",
        policy: options.egressMode
          ? {
              egressMode: options.egressMode,
              domainPreset: "none",
              allowedDomains: [],
              allowedCidrs: [],
            }
          : null,
      } as never,
    });
    await backend.startWorkload(workload, {
      secretData: options.secretData,
      registryPasswords: {},
      catalogItem: server.catalogItem,
      lease: LEASE,
    });
    return workload;
  }

  async function ask(
    workload: Awaited<ReturnType<typeof start>>,
    line: string,
  ): Promise<string> {
    const target = await workload.getStdioTarget();
    if (!target) throw new Error("nothing to attach to");
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stream = await target.open({ stdin, stdout });
    try {
      stdin.write(`${line}\n`);
      for await (const chunk of stdout) return String(chunk).trim();
      throw new Error("no answer");
    } finally {
      stream.close();
    }
  }

  test("a stdio server outlives its clients and is adopted by the next process", async () => {
    const server = await install({ script: ECHO });
    const workload = await start(server);
    await workload.waitForDeploymentReady(20, 500);

    expect(await ask(workload, "one")).toBe("one 1");
    expect(await ask(workload, "two")).toBe("two 2");

    const before = await backend.readInstance(workload);
    const later = await start(server);
    expect((await backend.readInstance(later))?.id).toBe(before?.id);
    expect(await ask(later, "three")).toBe("three 3");
  }, 60_000);

  test("an HTTP server is published on loopback only, and keeps its address when it is rebuilt", async () => {
    const server = await install({ script: HTTP_HELLO, http: true });
    const workload = await start(server);
    await workload.waitForDeploymentReady(20, 500);
    const url = workload.getHttpEndpointUrl() ?? "";

    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:2\d{4}\/mcp$/);
    expect(await (await fetch(url)).text()).toBe("hello /mcp");
    const container = await client.inspectContainer(workload.containerName);
    expect(container?.HostConfig.PortBindings?.["3000/tcp"]).toMatchObject([
      { HostIp: "127.0.0.1" },
    ]);

    await workload.stopDeployment();
    const rebuilt = await start(server);
    await rebuilt.waitForDeploymentReady(20, 500);
    expect(rebuilt.getHttpEndpointUrl()).toBe(url);
  }, 60_000);

  test("a secret file is there before the server starts, and secrets stay out of labels", async () => {
    const server = await install({
      script: `const fs = require("fs"); const file = "/secrets/TOKEN_FILE";
        const mode = (fs.statSync(file).mode & 0o777).toString(8);
        console.log(fs.readFileSync(file, "utf8"), mode, process.env.TOKEN_ENV); setInterval(() => {}, 1e6)`,
      environment: [
        secret("TOKEN_FILE", { mounted: true }),
        secret("TOKEN_ENV"),
      ],
    });
    const workload = await start(server, {
      secretData: { TOKEN_FILE: "from-file", TOKEN_ENV: "from-env" },
    });
    await workload.waitForDeploymentReady(20, 500);

    expect(await workload.getRecentLogs(5)).toContain("from-file 444 from-env");
    const container = await client.inspectContainer(workload.containerName);
    expect(JSON.stringify(container?.Config.Labels)).not.toContain("from-");
  }, 60_000);

  test("egress off cuts the server off and still answers over stdio", async () => {
    const server = await install({ script: FETCH_ON_REQUEST });
    const open = await start(server);
    await open.waitForDeploymentReady(20, 500);
    expect(await ask(open, OUTSIDE)).toBe("reached");

    const closed = await start(server, { egressMode: "off" });
    await closed.waitForDeploymentReady(20, 500);
    expect(await ask(closed, OUTSIDE)).toBe("blocked");
    expect(await ask(closed, "http://host.docker.internal:1")).toBe("blocked");

    await closed.removeDeployment();
    expect(await networksOf(server.mcpServer.id)).toEqual([]);
  }, 60_000);

  // These listen without being HTTP servers to Archestra, so nothing publishes
  // their port, as when Archestra runs in a container. Docker lets other
  // networks in on a published port, even one published on loopback.
  test("servers reach others in their environment, not in another one", async () => {
    const [staging, production] = await makeEnvironments();
    const caller = await start(
      await install({ script: FETCH_ON_REQUEST, environmentId: staging }),
    );
    const listenIn = async (environmentId?: string) =>
      start(await install({ script: HTTP_HELLO, environmentId }));
    const neighbour = await listenIn(staging);
    const others = [await listenIn(production), await listenIn()];
    for (const workload of [caller, neighbour, ...others]) {
      await workload.waitForDeploymentReady(20, 500);
    }

    expect(await ask(caller, await addressOf(neighbour))).toBe("reached");
    for (const other of others) {
      expect(await ask(caller, await addressOf(other))).toBe("blocked");
    }
  }, 60_000);

  test("a server that moved to another environment starts on that one's network", async () => {
    const [staging, production] = await makeEnvironments();
    const server = await install({ script: ECHO, environmentId: staging });
    const before = await backend.readInstance(await start(server));

    const moved = await start({
      ...server,
      catalogItem: { ...server.catalogItem, environmentId: production },
    });

    expect((await backend.readInstance(moved))?.id).not.toBe(before?.id);
    expect(await networkNamesOf(moved)).toEqual([
      expect.stringContaining(production),
    ]);
  }, 60_000);

  test("cleanup removes the network of a deleted environment once no server is on it", async () => {
    const [deleted, kept] = await makeEnvironments();
    const server = await install({ script: ECHO, environmentId: deleted });
    const workload = await start(server);
    await start(await install({ script: ECHO, environmentId: kept }));
    await db
      .update(schema.internalMcpCatalogTable)
      .set({ environmentId: null })
      .where(eq(schema.internalMcpCatalogTable.id, server.catalogItem.id));
    await db
      .delete(schema.environmentsTable)
      .where(eq(schema.environmentsTable.id, deleted));
    // Archestra's own containers are on it too, without the servers' labels.
    const [network] = await networksIn(deleted);
    const replica = await client.createContainer(`replica-${randomUUID()}`, {
      Image: IMAGE,
      Cmd: ["sleep", "60"],
      HostConfig: { NetworkMode: network.Id, Init: true },
    });
    await client.startContainer(replica.Id);
    const sweep = async () => {
      backend.startMaintenance();
      await sleep(2_000);
      backend.stopMaintenance();
    };

    try {
      await sweep();
      expect(await networksIn(deleted)).toHaveLength(1);

      await workload.stopDeployment();
      await sweep();
      expect(await networksIn(deleted)).toEqual([]);
      expect(await networksIn(kept)).toHaveLength(1);
    } finally {
      await client.removeContainer(replica.Id);
    }
  }, 60_000);

  test("a server let out again gives its own network back", async () => {
    const server = await install({ script: ECHO });
    await start(server, { egressMode: "off" });
    expect(await networksOf(server.mcpServer.id)).toHaveLength(1);

    const open = await start(server);

    await open.waitForDeploymentReady(20, 500);
    expect(await networksOf(server.mcpServer.id)).toEqual([]);
  }, 60_000);

  test("egress off is refused for an HTTP server Archestra could not reach", async () => {
    const server = await install({ script: HTTP_HELLO, http: true });

    await expect(start(server, { egressMode: "off" })).rejects.toThrow(
      /Run Archestra in a container, or use stdio/,
    );
    expect(await containersOf(server.mcpServer.id)).toEqual([]);
  }, 60_000);

  test("a crashing server says what it printed", async () => {
    const server = await install({
      script: `console.error("API_KEY is not set"); process.exit(3)`,
    });
    const workload = await start(server);

    await expect(workload.waitForDeploymentReady(40, 500)).rejects.toThrow(
      /exited with code 3[\s\S]*API_KEY is not set/,
    );
    expect(workload.statusSummary.state).toBe("failed");
    // Once, although it crashed several times.
    expect(workload.statusSummary.error?.split("API_KEY")).toHaveLength(2);
  }, 60_000);

  test("a command missing from the image is reported and leaves no container", async () => {
    const server = await install({ script: "" });
    if (server.catalogItem.localConfig) {
      server.catalogItem.localConfig.command = "no-such-command";
    }

    await expect(start(server)).rejects.toThrow(/no-such-command/);
    expect(await containersOf(server.mcpServer.id)).toEqual([]);
  }, 60_000);

  test("a container cut off before its first start is rebuilt", async () => {
    const server = await install({ script: ECHO });
    const { Id } = await client.createContainer(`leftover-${randomUUID()}`, {
      Image: IMAGE,
      Labels: {
        [DOCKER_LABELS.install]: organizationId,
        [DOCKER_LABELS.workload]: server.mcpServer.id,
      },
    });

    const workload = await start(server);
    await workload.waitForDeploymentReady(20, 500);

    const containers = await containersOf(server.mcpServer.id);
    expect(containers).toHaveLength(1);
    expect(containers[0].Id).not.toBe(Id);
  }, 60_000);

  test("a shell runs commands and reports how it ended", async () => {
    const workload = await start(await install({ script: ECHO }));
    await workload.waitForDeploymentReady(20, 500);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const session = await workload.execIntoContainer(stdin, stdout, stdout);
    const output = text(stdout);
    const ended = new Promise((resolve) => session.onClose(resolve));

    session.resize({ cols: 100, rows: 30 });
    stdin.write("echo $((6 * 7)); exit 4\n");

    expect(await ended).toMatchObject({ failed: true });
    stdout.end();
    expect(await output).toContain("42");
  }, 60_000);

  test("followed logs go on after the server is rebuilt", async () => {
    const server = await install({
      script: `console.log("started"); setInterval(() => {}, 1e6)`,
    });
    const workload = await start(server);
    const output = new PassThrough();
    let seen = "";
    output.on("data", (chunk) => {
      seen += chunk;
    });
    await workload.streamLogs(output, 10);
    await until(() => seen.includes("started"));

    await workload.stopDeployment();
    await start(server);

    await until(() => seen.split("started").length === 3);
    output.destroy();
  }, 60_000);

  test("cleanup removes only what belongs to a server that is not installed", async () => {
    const kept = await install({ script: ECHO });
    await start(kept);
    const orphanId = randomUUID();
    const foreign = await client.createContainer(`foreign-${orphanId}`, {
      Image: IMAGE,
      Labels: {
        [DOCKER_LABELS.install]: "another-install",
        [DOCKER_LABELS.workload]: orphanId,
      },
    });
    await client.createContainer(`orphan-${orphanId}`, {
      Image: IMAGE,
      Labels: {
        [DOCKER_LABELS.install]: organizationId,
        [DOCKER_LABELS.workload]: orphanId,
      },
    });
    try {
      backend.startMaintenance();
      await until(
        async () =>
          (await client.inspectContainer(`orphan-${orphanId}`)) === undefined,
      );
      expect(await client.inspectContainer(foreign.Id)).toBeDefined();
      expect(await containersOf(kept.mcpServer.id)).toHaveLength(1);
    } finally {
      backend.stopMaintenance();
      await client.removeContainer(foreign.Id);
    }
  }, 60_000);

  async function makeEnvironments(): Promise<[string, string]> {
    const [first, second] = await Promise.all(
      ["staging", "production"].map((name) =>
        EnvironmentModel.create({ organizationId, name }),
      ),
    );
    return [first.id, second.id];
  }

  /** By address, which does not depend on Docker resolving the name. */
  async function addressOf(workload: { containerName: string }) {
    const container = await client.inspectContainer(workload.containerName);
    const [network] = Object.values(container?.NetworkSettings.Networks ?? {});
    return `http://${network.IPAddress}:3000/`;
  }

  async function networkNamesOf(workload: { containerName: string }) {
    const container = await client.inspectContainer(workload.containerName);
    return Object.keys(container?.NetworkSettings.Networks ?? {});
  }

  function networksIn(environmentId: string) {
    return client.listNetworks([
      `${DOCKER_LABELS.environment}=${environmentId}`,
    ]);
  }

  function networksOf(workloadId: string) {
    return client.listNetworks([`${DOCKER_LABELS.workload}=${workloadId}`]);
  }

  function containersOf(workloadId: string) {
    return client.listContainers([`${DOCKER_LABELS.workload}=${workloadId}`]);
  }
});

// =============================================================================
// Internal helpers
// =============================================================================

const IMAGE = "node:24-alpine";
const OUTSIDE = "https://registry.npmjs.org/";
const LEASE = {
  assertOwned: async () => {},
  runFencedMutation: <T>(mutation: () => Promise<T>) => mutation(),
} as never;

/** Node as the first process ignores the signal, and each stop takes 5 s. */
const EXIT_ON_SIGTERM = `process.on("SIGTERM", () => process.exit(0));`;
/** Answers each line with the line and how many it has seen. */
const ECHO = `let n = 0; require("readline").createInterface({ input: process.stdin })
  .on("line", (line) => console.log(line, ++n))`;
const HTTP_HELLO = `setTimeout(() => require("http")
  .createServer((req, res) => res.end("hello " + req.url)).listen(3000), 1000)`;
const FETCH_ON_REQUEST = `require("readline").createInterface({ input: process.stdin })
  .on("line", (url) => fetch(url, { signal: AbortSignal.timeout(5000) })
    .then(() => console.log("reached"), () => console.log("blocked")))`;

function secret(key: string, extra: { mounted?: boolean } = {}) {
  return {
    key,
    type: "secret" as const,
    promptOnInstallation: true,
    required: true,
    ...extra,
  };
}

async function until(condition: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 30_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition was never met");
    await sleep(200);
  }
}
