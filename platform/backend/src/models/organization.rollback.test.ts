import { DEFAULT_THEME_ID } from "@archestra/shared";
import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";
import { UpdateAppearanceSettingsSchema } from "@/types";
import OrganizationModel from "./organization";

// Minimal valid 1x1 transparent PNG (Base64-encoded)
const VALID_PNG_BASE64 =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/58BAwAI/AL+hc2rNAAAAABJRU5ErkJggg==";

describe("OrganizationModel", () => {
  describe("getAppearanceSettings", () => {
    test("should return default appearance when no organization exists", async () => {
      // Ensure no organizations exist (test setup clears DB)
      const appearance = await OrganizationModel.getAppearanceSettings();

      expect(appearance).toEqual({
        theme: DEFAULT_THEME_ID,
        customFont: "lato",
        logo: null,
        logoDark: null,
        favicon: null,
        iconLogo: null,
        iconLogoDark: null,
        appName: null,
        ogDescription: null,
        footerText: null,
        chatLinks: null,
        chatErrorSupportMessage: null,
        slimChatErrorUi: false,
        animateChatPlaceholders: true,
      });
    });

    test("serves the process-local cache until patch invalidates it", async ({
      makeOrganization,
    }) => {
      const org = await makeOrganization();

      // Prime the cache, then change the row behind the model's back: the
      // cached value must be served (that's the point of the cache)...
      const before = await OrganizationModel.getAppearanceSettings();
      await db
        .update(schema.organizationsTable)
        .set({ theme: "twitter" })
        .where(eq(schema.organizationsTable.id, org.id));
      const cached = await OrganizationModel.getAppearanceSettings();
      expect(cached.theme).toBe(before.theme);

      // ...while a write through patch (the appearance update path) must
      // invalidate, so the next read reflects the new settings immediately.
      await OrganizationModel.patch(org.id, { theme: "claude" });
      const fresh = await OrganizationModel.getAppearanceSettings();
      expect(fresh.theme).toBe("claude");
    });

    test("should return first organization's appearance when multiple exist", async ({
      makeOrganization,
    }) => {
      // Create first organization with custom settings
      const firstOrg = await makeOrganization();
      await db
        .update(schema.organizationsTable)
        .set({ theme: "claude", customFont: "roboto" })
        .where(eq(schema.organizationsTable.id, firstOrg.id));

      // Create second organization with different settings
      await makeOrganization();

      const appearance = await OrganizationModel.getAppearanceSettings();

      // Should return first organization's appearance
      expect(appearance.theme).toBe("claude");
      expect(appearance.customFont).toBe("roboto");
    });

  });

  describe("getOrCreateDefaultOrganization", () => {
    test("should create default organization when none exists", async () => {
      const org = await OrganizationModel.getOrCreateDefaultOrganization();

      expect(org).toBeDefined();
      expect(org.id).toBe("default-org");
      expect(org.name).toBe("Default Organization");
      expect(org.slug).toBe("default");
    });

    test("should return existing organization when one exists", async ({
      makeOrganization,
    }) => {
      const existingOrg = await makeOrganization();

      const org = await OrganizationModel.getOrCreateDefaultOrganization();

      expect(org.id).toBe(existingOrg.id);
    });
  });

  describe("patch", () => {
    test("should persist the default OAuth token lifetime", async ({
      makeOrganization,
    }) => {
      const org = await makeOrganization();

      const found = await OrganizationModel.getById(org.id);

      expect(found?.oauthAccessTokenLifetimeSeconds).toBe(31_536_000);
    });

    test("should update organization theme", async ({ makeOrganization }) => {
      const org = await makeOrganization();

      const updated = await OrganizationModel.patch(org.id, {
        theme: "twitter",
      });

      expect(updated?.theme).toBe("twitter");
    });

    test("should update OAuth token lifetime", async ({ makeOrganization }) => {
      const org = await makeOrganization();

      const updated = await OrganizationModel.patch(org.id, {
        oauthAccessTokenLifetimeSeconds: 604_800,
      });

      expect(updated?.oauthAccessTokenLifetimeSeconds).toBe(604_800);
    });

    test("should accept valid PNG logo", async ({ makeOrganization }) => {
      const org = await makeOrganization();

      const updated = await OrganizationModel.patch(org.id, {
        logo: VALID_PNG_BASE64,
      });

      expect(updated?.logo).toBe(VALID_PNG_BASE64);
    });

    test("should accept null logo (removal)", async ({ makeOrganization }) => {
      const org = await makeOrganization();

      // First set a logo
      await OrganizationModel.patch(org.id, { logo: VALID_PNG_BASE64 });

      // Then remove it
      const updated = await OrganizationModel.patch(org.id, { logo: null });

      expect(updated?.logo).toBeNull();
    });

    test("should accept valid PNG logoDark", async ({ makeOrganization }) => {
      const org = await makeOrganization();

      const updated = await OrganizationModel.patch(org.id, {
        logoDark: VALID_PNG_BASE64,
      });

      expect(updated?.logoDark).toBe(VALID_PNG_BASE64);
    });

    test("should return null for non-existent organization", async () => {
      const updated = await OrganizationModel.patch("non-existent-id", {
        theme: "twitter",
      });

      expect(updated).toBeNull();
    });

    test("should return unchanged organization when data is empty", async ({
      makeOrganization,
    }) => {
      const org = await makeOrganization();

      // Patch with empty object should not throw "No values to set"
      const updated = await OrganizationModel.patch(org.id, {});

      expect(updated).not.toBeNull();
      expect(updated?.id).toBe(org.id);
      expect(updated?.theme).toBe(org.theme);
    });

    test("should return null when patching non-existent org with empty data", async () => {
      const updated = await OrganizationModel.patch("non-existent-id", {});

      expect(updated).toBeNull();
    });

    test("should set default agent ID", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });

      const updated = await OrganizationModel.patch(org.id, {
        defaultAgentId: agent.id,
      });

      expect(updated).not.toBeNull();
      expect(updated?.defaultAgentId).toBe(agent.id);
    });

    test("should clear default agent ID with null", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });

      await OrganizationModel.patch(org.id, { defaultAgentId: agent.id });

      const updated = await OrganizationModel.patch(org.id, {
        defaultAgentId: null,
      });

      expect(updated).not.toBeNull();
      expect(updated?.defaultAgentId).toBeNull();
    });
  });

  describe("patch logoDark validation (via UpdateAppearanceSettingsSchema)", () => {
    const parseLogoDarkField = (logoDark: string | null) =>
      UpdateAppearanceSettingsSchema.shape.logoDark.safeParse(logoDark);

    test("should accept valid PNG data URI", () => {
      const result = parseLogoDarkField(VALID_PNG_BASE64);
      expect(result.success).toBe(true);
    });

    test("should reject non-PNG data URI prefix", () => {
      const result = parseLogoDarkField(
        "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
      );
      expect(result.success).toBe(false);
    });
  });

  describe("patch logo validation (via UpdateAppearanceSettingsSchema)", () => {
    const parseLogoField = (logo: string | null) =>
      UpdateAppearanceSettingsSchema.shape.logo.safeParse(logo);

    describe("MIME type validation", () => {
      test("should reject non-PNG data URI prefix", () => {
        const result = parseLogoField(
          "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
        );

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error.issues).toHaveLength(1);
          expect(result.error.issues[0].message).toContain("PNG");
        }
      });
    });

    describe("Base64 validation", () => {
      test("should reject invalid Base64 payload", () => {
        const result = parseLogoField(
          "data:image/png;base64,NotAnImageJustText",
        );

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error.issues).toHaveLength(1);
          expect(result.error.issues[0].message).toContain("Base64");
        }
      });

      test("should reject valid Base64 but non-PNG content", () => {
        // "Hello World" encoded as Base64 — valid Base64 but not a PNG
        const result = parseLogoField("data:image/png;base64,SGVsbG8gV29ybGQ=");

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error.issues).toHaveLength(1);
          expect(result.error.issues[0].message).toContain("PNG image data");
        }
      });
    });

    describe("Format validation", () => {
      test("should reject plain text without data URI prefix", () => {
        const result = parseLogoField("just-a-random-string");

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error.issues).toHaveLength(1);
          expect(result.error.issues[0].message).toContain("data URI");
        }
      });

    });

    describe("Valid inputs", () => {
      test("should accept null", () => {
        const result = parseLogoField(null);

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data).toBeNull();
        }
      });

      test("should accept valid PNG data URI", () => {
        const result = parseLogoField(VALID_PNG_BASE64);

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data).toBe(VALID_PNG_BASE64);
        }
      });
    });
  });

  describe("chatLinks validation (via UpdateAppearanceSettingsSchema)", () => {
    const parseChatLinksField = (
      chatLinks:
        | {
            label: string;
            url: string;
          }[]
        | null,
    ) => UpdateAppearanceSettingsSchema.shape.chatLinks.safeParse(chatLinks);

    test("should accept up to 3 valid links", () => {
      const result = parseChatLinksField([
        {
          label: "Docs",
          url: "https://docs.example.com",
        },
        {
          label: "Status",
          url: "https://status.example.com",
        },
        {
          label: "Support",
          url: "https://support.example.com",
        },
      ]);

      expect(result.success).toBe(true);
    });

    test("should reject invalid URLs", () => {
      const result = parseChatLinksField([
        {
          label: "Docs",
          url: "not-a-url",
        },
      ]);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0]?.message).toContain(
          "valid HTTP or HTTPS URL",
        );
      }
    });

    test("should reject labels longer than 25 characters", () => {
      const result = parseChatLinksField([
        {
          label: "A".repeat(26),
          url: "https://docs.example.com",
        },
      ]);

      expect(result.success).toBe(false);
    });

    test("should reject more than 3 links", () => {
      const result = parseChatLinksField([
        {
          label: "One",
          url: "https://one.example.com",
        },
        {
          label: "Two",
          url: "https://two.example.com",
        },
        {
          label: "Three",
          url: "https://three.example.com",
        },
        {
          label: "Four",
          url: "https://four.example.com",
        },
      ]);

      expect(result.success).toBe(false);
    });
  });

  describe("getById", () => {
    test("should return defaultAgentId after patch", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });

      await OrganizationModel.patch(org.id, { defaultAgentId: agent.id });

      const fetched = await OrganizationModel.getById(org.id);
      expect(fetched).not.toBeNull();
      expect(fetched?.defaultAgentId).toBe(agent.id);
    });
  });

  describe("enableSkillToolsForAllOrgs", () => {
    test("flips orgs that haven't opted in and leaves enabled ones untouched", async ({
      makeOrganization,
    }) => {
      const offOrg = await makeOrganization();
      const onOrg = await makeOrganization();
      await OrganizationModel.patch(onOrg.id, { skillToolsEnabled: true });

      const flipped = await OrganizationModel.enableSkillToolsForAllOrgs();

      // Only the org that was off counts as flipped.
      expect(flipped).toBe(1);
      expect(
        (await OrganizationModel.getById(offOrg.id))?.skillToolsEnabled,
      ).toBe(true);
      expect(
        (await OrganizationModel.getById(onOrg.id))?.skillToolsEnabled,
      ).toBe(true);
    });

    test("is idempotent — a second run flips nothing", async ({
      makeOrganization,
    }) => {
      await makeOrganization();

      expect(await OrganizationModel.enableSkillToolsForAllOrgs()).toBe(1);
      expect(await OrganizationModel.enableSkillToolsForAllOrgs()).toBe(0);
    });
  });

  describe("slim engine projections", () => {
    test("getDefaultNetworkPolicy returns the stored policy", async ({
      makeOrganization,
    }) => {
      const policy = {
        egressMode: "restricted" as const,
        domainPreset: "none" as const,
        allowedDomains: ["registry.npmjs.org"],
        allowedCidrs: [],
      };
      const org = await makeOrganization({ defaultNetworkPolicy: policy });

      expect(await OrganizationModel.getDefaultNetworkPolicy(org.id)).toEqual(
        policy,
      );
    });

    test("getDefaultNetworkPolicy returns null when unset", async ({
      makeOrganization,
    }) => {
      const org = await makeOrganization({ defaultNetworkPolicy: null });

      expect(
        await OrganizationModel.getDefaultNetworkPolicy(org.id),
      ).toBeNull();
    });

    test("getDefaultNetworkPolicy returns null for an unknown organization", async () => {
      expect(
        await OrganizationModel.getDefaultNetworkPolicy("does-not-exist"),
      ).toBeNull();
    });

    test("getDefaultEngineTarget returns the namespace and id", async ({
      makeOrganization,
    }) => {
      const org = await makeOrganization({
        defaultEnvironmentNamespace: "engines-ns",
      });

      expect(await OrganizationModel.getDefaultEngineTarget(org.id)).toEqual({
        id: org.id,
        defaultEnvironmentNamespace: "engines-ns",
      });
    });

    test("listDefaultEngineTargets projects every organization to id + namespace", async ({
      makeOrganization,
    }) => {
      const a = await makeOrganization({
        defaultEnvironmentNamespace: "ns-a",
      });
      const b = await makeOrganization({ defaultEnvironmentNamespace: null });

      const targets = await OrganizationModel.listDefaultEngineTargets();
      const byId = new Map(targets.map((t) => [t.id, t]));

      // toEqual pins the exact key set: a `select()` would carry ~50 more
      // columns, including the base64 logo fields this projection exists to skip.
      expect(byId.get(a.id)).toEqual({
        id: a.id,
        defaultEnvironmentNamespace: "ns-a",
      });
      expect(byId.get(b.id)).toEqual({
        id: b.id,
        defaultEnvironmentNamespace: null,
      });
    });

    // The projections must not drift from the row they replace: an engine whose
    // egress policy silently resolved to null would run unrestricted.
    test("projections agree with the full row", async ({
      makeOrganization,
    }) => {
      const org = await makeOrganization({
        defaultNetworkPolicy: {
          egressMode: "off",
          domainPreset: "none",
          allowedDomains: [],
          allowedCidrs: [],
        },
        defaultEnvironmentNamespace: "engines-ns",
      });

      const full = await OrganizationModel.getById(org.id);

      expect(await OrganizationModel.getDefaultNetworkPolicy(org.id)).toEqual(
        full?.defaultNetworkPolicy,
      );
      expect(
        (await OrganizationModel.getDefaultEngineTarget(org.id))
          ?.defaultEnvironmentNamespace,
      ).toEqual(full?.defaultEnvironmentNamespace);
    });
  });
});
