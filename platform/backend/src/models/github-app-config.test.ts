import { describe, expect } from "vitest";
import { GithubAppConfigModel } from "@/models";
import GithubPatModel from "@/models/github-pat";
import { secretManager } from "@/secrets-manager";
import { test } from "@/test";

describe("GithubAppConfigModel", () => {
  test("create persists fields and defaults githubUrl", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const config = await GithubAppConfigModel.create({
      organizationId: org.id,
      name: "Primary app",
      appId: "12345",
      installationId: "67890",
    });

    expect(config.name).toBe("Primary app");
    expect(config.appId).toBe("12345");
    expect(config.installationId).toBe("67890");
    expect(config.githubUrl).toBe("https://api.github.com");
    expect(config.secretId).toBeNull();
  });

  test("findByOrganization only returns the org's configs", async ({
    makeOrganization,
  }) => {
    const orgA = await makeOrganization();
    const orgB = await makeOrganization();
    await GithubAppConfigModel.create({
      organizationId: orgA.id,
      name: "A",
      appId: "1",
      installationId: "1",
    });
    await GithubAppConfigModel.create({
      organizationId: orgB.id,
      name: "B",
      appId: "2",
      installationId: "2",
    });

    const listA = await GithubAppConfigModel.findByOrganization(orgA.id);
    expect(listA).toHaveLength(1);
    expect(listA[0].name).toBe("A");
  });

  test("findByIdForOrganization enforces org ownership", async ({
    makeOrganization,
  }) => {
    const orgA = await makeOrganization();
    const orgB = await makeOrganization();
    const config = await GithubAppConfigModel.create({
      organizationId: orgA.id,
      name: "A",
      appId: "1",
      installationId: "1",
    });

    const sameOrg = await GithubAppConfigModel.findByIdForOrganization({
      id: config.id,
      organizationId: orgA.id,
    });
    const otherOrg = await GithubAppConfigModel.findByIdForOrganization({
      id: config.id,
      organizationId: orgB.id,
    });

    expect(sameOrg?.id).toBe(config.id);
    expect(otherOrg).toBeNull();
  });

  test("findByIdForAudit omits the secret handle", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const secret = await secretManager().createSecret(
      { apiToken: "pem" },
      "audited-app",
    );
    const config = await GithubAppConfigModel.create({
      organizationId: org.id,
      name: "Audited",
      appId: "1",
      installationId: "1",
      secretId: secret.id,
    });

    const snapshot = await GithubAppConfigModel.findByIdForAudit(
      config.id,
      org.id,
    );
    expect(snapshot).not.toBeNull();
    expect(snapshot).not.toHaveProperty("secretId");
    expect(snapshot?.name).toBe("Audited");
  });
});

test("individual credential lookups select the requested kind and organization", async ({
  makeOrganization,
}) => {
  const organization = await makeOrganization();
  const otherOrganization = await makeOrganization();
  const app = await GithubAppConfigModel.create({
    organizationId: organization.id,
    name: "App",
    appId: "1",
    installationId: "2",
  });
  const first = await GithubPatModel.create({
    organizationId: organization.id,
    name: "First token",
  });
  const second = await GithubPatModel.create({
    organizationId: organization.id,
    name: "Second token",
  });
  expect(
    await GithubPatModel.findByIdForOrganization({
      id: second.id,
      organizationId: organization.id,
    }),
  ).toMatchObject({ id: second.id, name: "Second token" });
  expect(
    await GithubPatModel.findByIdForOrganization({
      id: first.id,
      organizationId: otherOrganization.id,
    }),
  ).toBeNull();
  expect(
    await GithubPatModel.findByIdForOrganization({
      id: app.id,
      organizationId: organization.id,
    }),
  ).toBeNull();
  expect(
    await GithubAppConfigModel.findByIdForOrganization({
      id: first.id,
      organizationId: organization.id,
    }),
  ).toBeNull();
});
