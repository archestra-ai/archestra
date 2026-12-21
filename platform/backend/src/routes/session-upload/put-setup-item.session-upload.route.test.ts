import db, { schema } from "@/database";
import { expect, test } from "@/test";
import {
  bearer,
  signedInDevice,
  sessionUploadApp,
  sha256,
} from "./session-upload.test-helpers";

test("syncs only the caller's changed personal item, including undo of a new skill", async ({
  makeOrganization,
  makeUser,
}) => {
  const app = await sessionUploadApp();
  try {
    const organizationId = (await makeOrganization()).id;
    const alice = await signedInDevice({
      organizationId,
      userId: (await makeUser()).id,
    });
    const bob = await signedInDevice({
      organizationId,
      userId: (await makeUser()).id,
    });
    const path = "~/.claude/skills/deploy/SKILL.md";
    const item = (text: string) => ({
      path,
      kind: "skill",
      label: "deploy",
      name: "deploy",
      text,
      sha256: sha256(text),
      scope: "personal",
      mtime: "2026-01-02T00:00:00Z",
    });
    const send = (token: string, payload: object) =>
      app.inject({
        method: "PUT",
        url: "/api/session-uploads/setup/item",
        headers: bearer(token),
        payload,
      });
    const read = async (token: string) =>
      (
        await app.inject({
          method: "GET",
          url: "/api/session-uploads/state",
          headers: bearer(token),
        })
      ).json();
    expect((await send("invalid", { item: item("text") })).statusCode).toBe(
      401,
    );
    expect(
      (await send(alice.token, { item: { ...item("bad"), text: "different" } }))
        .statusCode,
    ).toBe(422);
    expect(
      (
        await send(alice.token, {
          item: { ...item("bad"), scope: { repo: "app" } },
        })
      ).statusCode,
    ).toBe(400);
    expect((await send(alice.token, { item: item("old") })).statusCode).toBe(
      200,
    );
    expect((await send(alice.token, { item: item("new") })).statusCode).toBe(
      200,
    );
    const [stored] = await db.select().from(schema.agentSetupItemsTable);
    expect(stored).toMatchObject({
      text: "new",
      deviceMtime: new Date("2026-01-02T00:00:00Z"),
    });
    await send(bob.token, { item: item("other") });
    await send(alice.token, {
      item: { ...item("keep"), path: "~/.claude/CLAUDE.md", kind: "rule" },
    });
    expect((await send(alice.token, { remove: path })).statusCode).toBe(200);
    expect(await read(alice.token)).toMatchObject({
      needsSetup: true,
      setup: [{ path: "~/.claude/CLAUDE.md", sha256: sha256("keep") }],
    });
    expect((await read(bob.token)).setup).toEqual([
      { path, sha256: sha256("other") },
    ]);
  } finally {
    await app.close();
  }
});
