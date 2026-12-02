import { describe, expect } from "vitest";
import { test } from "@/test";
import skillRoutes from "./skill.routes";
import { MANIFEST, useSkillRouteTestApp } from "./skill.test-helpers";

describe("DELETE /api/skills/:id", () => {
  const ctx = useSkillRouteTestApp(skillRoutes);

  test("a deleted skill leaves the list and 404s on repeat delete", async () => {
    const created = (
      await ctx.app.inject({
        method: "POST",
        url: "/api/skills",
        payload: { content: MANIFEST },
      })
    ).json();

    await ctx.app.inject({
      method: "DELETE",
      url: `/api/skills/${created.id}`,
    });

    const list = (
      await ctx.app.inject({ method: "GET", url: "/api/skills" })
    ).json();
    expect(list.data.map((s: { id: string }) => s.id)).not.toContain(
      created.id,
    );

    const repeat = await ctx.app.inject({
      method: "DELETE",
      url: `/api/skills/${created.id}`,
    });
    expect(repeat.statusCode).toBe(404);
  });
});
