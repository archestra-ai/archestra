import { eq } from "drizzle-orm";
import config from "@/config";
import db, { schema } from "@/database";
import { enterpriseTier } from "@/enterprise-tier";
import logger from "@/logging";
import {
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  OrganizationModel,
} from "@/models";
import GuardrailsDeploymentModel from "@/models/guardrails-deployment";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import { describe, expect, test, vi } from "@/test";
import { spyOnLogger } from "@/test/logging";
import {
  migrateReviewSummaryEnvSelection,
  readGuardrailsV2Activation,
  setGuardrailsDeployment,
  turnOnForFirstPolicy,
} from "./guardrails-deployment";

spyOnLogger();

describe("readGuardrailsV2Activation", () => {
  test("a stored false is inactive, and a thrown read is not that result", async () => {
    const previous = config.openappa.enabled;
    config.openappa.enabled = true;
    try {
      await expect(readGuardrailsV2Activation(async () => false)).resolves.toBe(
        "inactive",
      );
      await expect(
        readGuardrailsV2Activation(async () => {
          throw new Error("deployment row unavailable");
        }),
      ).rejects.toThrow("deployment row unavailable");
    } finally {
      config.openappa.enabled = previous;
    }
  });

  test("the persisted row toggles the same predicate between reads", async () => {
    const previous = config.openappa.enabled;
    config.openappa.enabled = true;
    try {
      await GuardrailsDeploymentModel.setEnabled(false);
      await expect(readGuardrailsV2Activation()).resolves.toBe("inactive");
      await GuardrailsDeploymentModel.setEnabled(true);
      await expect(readGuardrailsV2Activation()).resolves.toBe("active");
      config.openappa.enabled = false;
      await expect(readGuardrailsV2Activation()).resolves.toBe("inactive");
    } finally {
      config.openappa.enabled = previous;
    }
  });

  test("enforcement turns off at the small-team threshold unless the enterprise licence is set", async () => {
    const previous = config.openappa.enabled;
    const previousCore = config.enterpriseFeatures.core;
    const setCore = (value: boolean) =>
      Object.defineProperty(config.enterpriseFeatures, "core", {
        value,
        writable: true,
        configurable: true,
      });
    config.openappa.enabled = true;
    setCore(false);
    try {
      await GuardrailsDeploymentModel.setEnabled(true);
      enterpriseTier.setUserCountForTesting(29);
      await expect(readGuardrailsV2Activation()).resolves.toBe("active");
      enterpriseTier.setUserCountForTesting(30);
      await expect(readGuardrailsV2Activation()).resolves.toBe("inactive");
      setCore(true);
      await expect(readGuardrailsV2Activation()).resolves.toBe("active");
    } finally {
      config.openappa.enabled = previous;
      setCore(previousCore);
      enterpriseTier.setUserCountForTesting(0);
    }
  });
});

describe("migrateReviewSummaryEnvSelection", () => {
  const withEnvPair = async (run: () => Promise<void>) => {
    const previous = config.openappa.reviewSummary;
    config.openappa.reviewSummary = {
      provider: "openai",
      model: "gpt-4o-mini",
    };
    try {
      await run();
    } finally {
      if (previous === undefined) delete config.openappa.reviewSummary;
      else config.openappa.reviewSummary = previous;
    }
  };

  const makeOrgKeyServing = async (
    fixtures: {
      makeSecret: (params: {
        secret: Record<string, string>;
      }) => Promise<{ id: string }>;
      makeLlmProviderApiKey: (
        organizationId: string,
        secretId: string,
        overrides: { provider: "openai" },
      ) => Promise<{ id: string }>;
    },
    modelId: string,
  ) => {
    const organization =
      await OrganizationModel.getOrCreateDefaultOrganization();
    const secret = await fixtures.makeSecret({ secret: { apiKey: "sk-env" } });
    const key = await fixtures.makeLlmProviderApiKey(
      organization.id,
      secret.id,
      { provider: "openai" },
    );
    const model = await ModelModel.create({
      externalId: `openai/${modelId}`,
      provider: "openai",
      modelId,
      contextLength: 128_000,
      inputModalities: ["text"],
      outputModalities: ["text"],
      supportsToolCalling: true,
      lastSyncedAt: new Date(),
    });
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
      model.id,
    ]);
    return { keyId: key.id, modelId: model.id };
  };

  test("saves the environment pair as the Guardrails review summary model", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const served = await makeOrgKeyServing(
      { makeSecret, makeLlmProviderApiKey },
      "gpt-4o-mini",
    );
    await withEnvPair(migrateReviewSummaryEnvSelection);
    expect(await GuardrailsDeploymentModel.get()).toMatchObject({
      reviewSummaryModelId: served.modelId,
      reviewSummaryLlmApiKeyId: served.keyId,
    });
  });

  test("keeps a model already picked in Guardrails settings", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const picked = await makeOrgKeyServing(
      { makeSecret, makeLlmProviderApiKey },
      "gpt-5-mini",
    );
    await makeOrgKeyServing(
      { makeSecret, makeLlmProviderApiKey },
      "gpt-4o-mini",
    );
    await GuardrailsDeploymentModel.set({
      reviewSummaryModelId: picked.modelId,
      reviewSummaryLlmApiKeyId: picked.keyId,
    });
    await withEnvPair(migrateReviewSummaryEnvSelection);
    expect(await GuardrailsDeploymentModel.get()).toMatchObject({
      reviewSummaryModelId: picked.modelId,
      reviewSummaryLlmApiKeyId: picked.keyId,
    });
  });

  test("saves nothing when no organization key serves the model", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    await makeOrgKeyServing({ makeSecret, makeLlmProviderApiKey }, "gpt-5");
    await withEnvPair(migrateReviewSummaryEnvSelection);
    expect(await GuardrailsDeploymentModel.get()).toMatchObject({
      reviewSummaryModelId: null,
      reviewSummaryLlmApiKeyId: null,
    });
  });
});

describe("setGuardrailsDeployment", () => {
  test("logs who switched enforcement and what it was before and after", async () => {
    await GuardrailsDeploymentModel.setEnabled(true);
    const info = vi.mocked(logger.info);

    await setGuardrailsDeployment({ enabled: false }, { userId: "user-1" });

    expect(info).toHaveBeenCalledWith(
      {
        userId: "user-1",
        before: expect.objectContaining({ enabled: true }),
        after: expect.objectContaining({ enabled: false }),
      },
      expect.stringMatching(
        /^Guardrails (enforcement switched off|deployment settings changed)$/,
      ),
    );
  });

  test("turning enforcement back on queues a pull for every organization whose policy syncs from a repository", async ({
    makeOrganization,
  }) => {
    const syncing = (await makeOrganization()).id;
    const stopped = (await makeOrganization()).id;
    for (const organizationId of [syncing, stopped])
      await OpenAppaGithubSyncModel.save(organizationId, {
        repo: "acme/policies",
        ref: null,
        path: "appa.toml",
        interval: "15m",
        githubPatId: null,
        githubAppConfigId: null,
      });
    await OpenAppaGithubSyncModel.setInterval(stopped, null);
    const queued = async () =>
      (
        await db
          .select()
          .from(schema.tasksTable)
          .where(eq(schema.tasksTable.taskType, "openappa_github_sync"))
      ).map(
        (task) => (task.payload as { organizationId: string }).organizationId,
      );
    const clear = () =>
      db
        .delete(schema.tasksTable)
        .where(eq(schema.tasksTable.taskType, "openappa_github_sync"));
    await GuardrailsDeploymentModel.setEnabled(false);
    await clear();

    // What merged while enforcement was off is pulled now, not at the next
    // scheduled check.
    await setGuardrailsDeployment({ enabled: true });
    expect(await queued()).toContain(syncing);
    expect(await queued()).not.toContain(stopped);

    // Already on: another settings change queues nothing.
    await clear();
    await setGuardrailsDeployment({ enabled: true });
    expect(await queued()).toEqual([]);
  });
});

describe("turnOnForFirstPolicy", () => {
  test("saves Enforce only while no mode was saved, and never overwrites one", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    config.openappa.enabled = true;
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    await makeMember(userId, organizationId, { role: "admin" });
    const first = { organizationId, userId, revision: 1 };

    for (const mode of ["off", "observe"] as const) {
      await setGuardrailsDeployment({ mode });
      const before = await GuardrailsDeploymentModel.get();
      await expect(turnOnForFirstPolicy(first)).resolves.toMatchObject({
        turnedOn: false,
      });
      expect(await GuardrailsDeploymentModel.get()).toEqual(before);
    }

    await db.delete(schema.guardrailsDeploymentTable);
    await GuardrailsDeploymentModel.set({
      unapprovableBlockMode: "allow",
      humanApprovalMode: "unattended",
    });
    await expect(turnOnForFirstPolicy(first)).resolves.toEqual({
      enabled: true,
      turnedOn: true,
    });
    // The switch is written with Enforce's legacy block column, so an older
    // replica lets no blocked call through; the other legacy settings stay as stored.
    expect(await GuardrailsDeploymentModel.get()).toMatchObject({
      mode: "enforce",
      enabled: true,
      unapprovableBlockMode: "refuse",
      humanApprovalMode: "unattended",
    });
  });

  test("a save that names no mode leaves it unsaved, so the first publish still switches on", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    config.openappa.enabled = true;
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    await makeMember(userId, organizationId, { role: "admin" });
    await setGuardrailsDeployment({ unsupportedClientAction: "block" });
    expect(await GuardrailsDeploymentModel.get()).toMatchObject({
      mode: null,
      enabled: false,
    });
    await expect(
      turnOnForFirstPolicy({ organizationId, userId, revision: 1 }),
    ).resolves.toEqual({ enabled: true, turnedOn: true });
  });

  test("an Off saved after the first-publish check wins over its write", async () => {
    // A fresh deployment passes the check; then an administrator saves Off.
    await setGuardrailsDeployment({ mode: "off" });
    expect(await GuardrailsDeploymentModel.turnOnIfNeverSet()).toBe(false);
    expect(await GuardrailsDeploymentModel.get()).toMatchObject({
      mode: "off",
      enabled: false,
    });
    await db.delete(schema.guardrailsDeploymentTable);
    expect(await GuardrailsDeploymentModel.turnOnIfNeverSet()).toBe(true);
    expect(await GuardrailsDeploymentModel.turnOnIfNeverSet()).toBe(false);
  });
});

describe("GuardrailsDeploymentModel.reset", () => {
  test("puts every deployment setting back to its column default", async () => {
    await setGuardrailsDeployment({
      mode: "observe",
      personApproval: "auto_everywhere",
      enforcedMarks: ["payments"],
      unsupportedClientAction: "block",
    });
    await db.transaction((tx) => GuardrailsDeploymentModel.reset(tx));
    expect(await db.select().from(schema.guardrailsDeploymentTable)).toEqual(
      [],
    );
    // With no row, the settings read as a row holding only column defaults.
    const table = schema.guardrailsDeploymentTable;
    await db.insert(table).values({ id: "defaults" });
    // The unused column a later migration drops is not part of the settings.
    const [{ unusedYellSwitch: _unused, ...defaults }] = await db
      .select()
      .from(table)
      .where(eq(table.id, "defaults"));
    await db.delete(table).where(eq(table.id, "defaults"));
    expect({
      ...(await GuardrailsDeploymentModel.get()),
      id: "defaults",
    }).toEqual(defaults);
  });
});
