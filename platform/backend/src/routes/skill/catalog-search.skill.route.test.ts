import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { OrganizationModel } from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";

describe("GET /api/skills/catalog/search", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;

  beforeEach(async ({ makeOrganization, makeUser }) => {
    user = await makeUser();
    organizationId = (await makeOrganization()).id;

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      (request as typeof request & { user: unknown }).user = user;
      (request as typeof request & { organizationId: string }).organizationId =
        organizationId;
    });

    const { default: skillRoutes } = await import("./skill.routes");
    await app.register(skillRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  test.each(["a", "an", "the", "of"])(
    "answers the common word %j with skills that start with it",
    async (word) => {
      // These are stop words the index leaves out, and each is also how a
      // longer word starts ("the" → "theme"). They used to return nothing.
      const response = await app.inject({
        method: "GET",
        url: `/api/skills/catalog/search?q=${word}`,
      });

      expect(response.statusCode).toBe(200);
      const { results } = response.json() as {
        results: Array<{
          name: string;
          repo: string;
          skillPath: string;
          description: string;
        }>;
      };
      expect(results.length).toBeGreaterThan(0);
      // Every result holds a word that starts with what was typed.
      const startsWithWord = new RegExp(`(^|[^a-z0-9])${word}[a-z0-9]`, "i");
      for (const result of results) {
        expect(
          [result.name, result.repo, result.skillPath, result.description].join(
            "\n",
          ),
        ).toMatch(startsWithWord);
      }
    },
  );

  test("403s when the org has disabled the online skill catalog", async () => {
    await OrganizationModel.patch(organizationId, {
      onlineSkillCatalogEnabled: false,
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/skills/catalog/search?q=pdf",
    });

    expect(response.statusCode).toBe(403);
  });
});
