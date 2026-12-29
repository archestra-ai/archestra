import type { ImagePullSecretConfig } from "@archestra/shared";
import type { ImagePullPolicy } from "@archestra/shared/mcp-image-pull-policy";
import logger from "@/logging";
import type { DockerClient, DockerRegistryAuth } from "./docker-client";

/** Brings the images servers need onto the Docker host. */
export class ImageStore {
  /** By catalog item too: one item's login says nothing about another's. */
  private readonly pulledAt = new Map<string, number>();
  private readonly pulls = new Map<string, Promise<void>>();

  constructor(private readonly client: DockerClient) {}

  /** Whether a server cannot start before `pull` has run. */
  async needsPull(
    image: string,
    policy: ImagePullPolicy,
    catalogId?: string,
  ): Promise<boolean> {
    const key = `${catalogId} ${image}`;
    const age = Date.now() - (this.pulledAt.get(key) ?? 0);
    const present = Boolean(await this.client.inspectImage(image));
    if (present) return policy === "Always" && age > PULLED_JUST_NOW_MS;
    if (policy === "Never") {
      throw new Error(
        `The image ${image} is not on the Docker host, and its pull policy is "Never". Load it there, or change the policy.`,
      );
    }
    return true;
  }

  /** Installs that share a catalog item share a pull that is under way. */
  pull(
    image: string,
    logins: DockerRegistryAuth[],
    catalogId: string,
  ): Promise<void> {
    const key = `${catalogId} ${image}`;
    const running = this.pulls.get(key);
    if (running) return running;
    const pull = this.pullNow(image, logins)
      .then(() => {
        this.pulledAt.set(key, Date.now());
      })
      .finally(() => this.pulls.delete(key));
    this.pulls.set(key, pull);
    return pull;
  }

  private async pullNow(
    image: string,
    logins: DockerRegistryAuth[],
  ): Promise<void> {
    const matching = logins.filter(
      ({ serveraddress }) => registryHost(serveraddress) === registryOf(image),
    );
    const startedAt = Date.now();
    let failure: unknown;
    // Like a Kubernetes node, tries every login saved for the registry.
    for (const auth of matching.length > 0 ? matching : [undefined]) {
      try {
        await this.client.pullImage({ reference: image, auth });
        logger.info(
          { image, durationMs: Date.now() - startedAt },
          "Pulled MCP server image",
        );
        return;
      } catch (error) {
        failure = error;
      }
    }
    const reason = failure instanceof Error ? failure.message : String(failure);
    throw new Error(`Could not pull the image ${image}: ${reason}`);
  }
}

/** The registry logins a catalog item saved, with their passwords. */
export function registryLogins(
  pullSecrets: ImagePullSecretConfig[] | undefined,
  /** By the key they have in the catalog item's secret. */
  passwords: Record<string, string>,
): DockerRegistryAuth[] {
  return (pullSecrets ?? []).flatMap((entry) => {
    if (entry.source !== "credentials") return [];
    const { server, username } = entry;
    const password = passwords[`__regcred_password:${server}:${username}`];
    if (!password) {
      logger.warn(
        { server, username },
        "Skipping a registry login without a saved password",
      );
      return [];
    }
    return [{ serveraddress: server, username, password }];
  });
}

/** The digest the registry knows a local image by. */
export function registryDigest(
  image: string,
  repoDigests: string[] | null,
): string | undefined {
  const digests = repoDigests ?? [];
  const repository = image.split("@")[0].replace(/:[^:/]*$/, "");
  const match =
    digests.find((digest) => digest.split("@")[0] === repository) ??
    // Docker shortens the names of Docker Hub images.
    (digests.length === 1 ? digests[0] : undefined);
  return match?.split("@")[1];
}

// =============================================================================
// Internal helpers
// =============================================================================

/** Long enough for a restart to use the image that was pulled for it. */
const PULLED_JUST_NOW_MS = 60_000;
const DOCKER_HUB = "docker.io";

function registryOf(image: string): string {
  const slash = image.indexOf("/");
  const first = image.slice(0, Math.max(slash, 0));
  const isHost = /[.:]/.test(first) || first === "localhost";
  return isHost ? registryHost(first) : DOCKER_HUB;
}

function registryHost(address: string): string {
  const host = address
    .trim()
    .replace(/^[a-z]+:\/\//i, "")
    .split("/")[0]
    .toLowerCase();
  return /^(index\.|registry-1\.)?docker\.io$/.test(host) ? DOCKER_HUB : host;
}
