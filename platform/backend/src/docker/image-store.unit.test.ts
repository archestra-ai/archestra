import { describe, expect, test } from "vitest";
import type { DockerClient, DockerRegistryAuth } from "./docker-client";
import { ImageStore, registryDigest, registryLogins } from "./image-store";

/** An engine with some images, and a registry that accepts one login. */
function fakeEngine(params: { present?: string[]; accepts?: string }) {
  const present = new Set(params.present);
  const attempts: Array<string | undefined> = [];
  const client = {
    inspectImage: async (image: string) =>
      present.has(image) ? { Id: image, RepoDigests: [] } : undefined,
    pullImage: async ({
      reference,
      auth,
    }: {
      reference: string;
      auth?: DockerRegistryAuth;
    }) => {
      attempts.push(auth?.username);
      if (params.accepts && auth?.username !== params.accepts) {
        throw new Error("unauthorized");
      }
      present.add(reference);
    },
  } as unknown as DockerClient;
  return { client, attempts };
}

describe("ImageStore", () => {
  test("pulls a missing image, and a moving tag again on each start", async () => {
    const { client } = fakeEngine({ present: ["ghcr.io/a/b:latest"] });
    const images = new ImageStore(client);

    expect(await images.needsPull("ghcr.io/a/b:1", "IfNotPresent")).toBe(true);
    expect(await images.needsPull("ghcr.io/a/b:latest", "IfNotPresent")).toBe(
      false,
    );
    expect(await images.needsPull("ghcr.io/a/b:latest", "Always")).toBe(true);
  });

  test("the start right after a pull uses the pulled image", async () => {
    const { client } = fakeEngine({});
    const images = new ImageStore(client);
    await images.pull("ghcr.io/a/b:latest", [], "a");

    expect(await images.needsPull("ghcr.io/a/b:latest", "Always", "a")).toBe(
      false,
    );
    // Another catalog item's login has not been tried yet.
    expect(await images.needsPull("ghcr.io/a/b:latest", "Always", "b")).toBe(
      true,
    );
  });

  test("starts that need the same image at once pull it once", async () => {
    const { client, attempts } = fakeEngine({});
    const images = new ImageStore(client);

    await Promise.all([
      images.pull("ghcr.io/a/b:1", [], "a"),
      images.pull("ghcr.io/a/b:1", [], "a"),
    ]);
    expect(attempts).toHaveLength(1);

    await images.pull("ghcr.io/a/b:1", [], "a");
    expect(attempts).toHaveLength(2);
  });

  test("says so when an image that is never pulled is missing", async () => {
    const images = new ImageStore(fakeEngine({}).client);

    await expect(images.needsPull("my-image", "Never")).rejects.toThrow(
      'The image my-image is not on the Docker host, and its pull policy is "Never"',
    );
  });

  test("tries each login of the image's own registry, and no other", async () => {
    const { client, attempts } = fakeEngine({ accepts: "second" });
    const login = (serveraddress: string, username: string) => ({
      serveraddress,
      username,
      password: "x",
    });

    await new ImageStore(client).pull(
      "registry.example.com:5000/a:1",
      [
        login("ghcr.io", "other"),
        login("registry.example.com:5000", "first"),
        login("https://registry.example.com:5000/v2/", "second"),
      ],
      "a",
    );

    expect(attempts).toEqual(["first", "second"]);
  });

  test("a login for Docker Hub applies to an image without a registry", async () => {
    const { client, attempts } = fakeEngine({});

    await new ImageStore(client).pull(
      "team/server:1",
      [
        {
          serveraddress: "https://index.docker.io/v1/",
          username: "hub",
          password: "x",
        },
      ],
      "a",
    );

    expect(attempts).toEqual(["hub"]);
  });

  test("a failed pull names the image and the registry's reason", async () => {
    const { client } = fakeEngine({ accepts: "somebody" });

    await expect(
      new ImageStore(client).pull("ghcr.io/a/b:1", [], "a"),
    ).rejects.toThrow("Could not pull the image ghcr.io/a/b:1: unauthorized");
  });
});

test("registryLogins skips an entry without a password", () => {
  expect(
    registryLogins(
      [
        { source: "credentials", server: "ghcr.io", username: "bot" },
        { source: "credentials", server: "quay.io", username: "bot" },
      ],
      { "__regcred_password:quay.io:bot": "secret" },
    ),
  ).toEqual([
    { serveraddress: "quay.io", username: "bot", password: "secret" },
  ]);
});

test("registryDigest picks the digest of the image's own repository", () => {
  const digests = ["ghcr.io/a/mirror@sha256:1", "ghcr.io/a/b@sha256:2"];

  expect(registryDigest("ghcr.io/a/b:latest", digests)).toBe("sha256:2");
  expect(registryDigest("docker.io/library/redis", ["redis@sha256:3"])).toBe(
    "sha256:3",
  );
  expect(registryDigest("local-build", [])).toBeUndefined();
});
