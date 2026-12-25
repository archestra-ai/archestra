// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import { createKnowledgeFile } from "@/services/knowledge-file-bytes";
import { ResourcePermissions } from "@/services/resource-permissions";
import {
  accessGrants,
  beforeEach,
  describe,
  expect,
  type TestAccess,
  test,
} from "@/test";
import { useRouteTestApp } from "@/test/route-test-app";
import knowledgeFileRoutes from "./knowledge-file.routes";

const AUTHOR_ACTIONS = [
  "read",
  "use",
  "update",
  "delete",
  "manage-permissions",
];

describe("scoped knowledge file grants", () => {
  const ctx = useRouteTestApp(knowledgeFileRoutes);

  beforeEach(async ({ makeMember }) => {
    await makeMember(ctx.user.id, ctx.organizationId, { role: "admin" });
  });

  function createFile(filename: string, access: TestAccess) {
    return createKnowledgeFile({
      filename,
      organizationId: ctx.organizationId,
      directoryId: null,
      uploadedBy: ctx.user.id,
      mimeType: "text/plain",
      sizeBytes: 5,
      data: Buffer.from("hello"),
      contentHash: `hash-${filename}`,
      ...accessGrants(access),
    });
  }

  test("an editor's file actions follow the sharing level", async ({
    makeUser,
    makeMember,
  }) => {
    const owner = ctx.user;
    const editor = await makeUser();
    await makeMember(editor.id, ctx.organizationId, { role: "editor" });
    const personal = await createFile("personal.txt", "personal");
    const shared = await createFile("shared.txt", { users: [editor.id] });
    const editable = await createFile("notes.txt", {
      users: [editor.id],
      preset: "edit",
    });

    ctx.user = editor;
    for (const [file, expected] of [
      [personal, 404],
      [shared, 403],
    ] as const) {
      const url = `/api/knowledge-files/${file.id}`;
      for (const payload of [
        { filename: "draft.txt", directoryId: null },
        { labels: [{ key: "stage", value: "draft" }] },
      ]) {
        const response = await ctx.app.inject({
          method: "PATCH",
          url,
          payload,
        });
        expect(response.statusCode, response.body).toBe(expected);
      }
      const deleted = await ctx.app.inject({ method: "DELETE", url });
      expect(deleted.statusCode, deleted.body).toBe(expected);
    }
    const url = `/api/knowledge-files/${editable.id}`;
    const renamed = await ctx.app.inject({
      method: "PATCH",
      url,
      payload: { filename: "final.txt" },
    });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect((await ctx.app.inject({ method: "DELETE", url })).statusCode).toBe(
      403,
    );

    ctx.user = owner;
    const list = await ctx.app.inject({
      method: "GET",
      url: "/api/knowledge-files",
    });
    expect(list.json().data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: personal.id,
          filename: personal.filename,
          labels: [],
        }),
        expect.objectContaining({
          id: shared.id,
          filename: shared.filename,
          labels: [],
        }),
        expect.objectContaining({ id: editable.id, filename: "final.txt" }),
      ]),
    );
  });

  test("bulk delete applies the delete grant to each visible file", async ({
    makeUser,
    makeMember,
  }) => {
    const editor = await makeUser();
    await makeMember(editor.id, ctx.organizationId, { role: "editor" });
    const personal = await createFile("personal.txt", "personal");
    const shared = await createFile("team.txt", { users: [editor.id] });
    const managed = await createFile("managed.txt", {
      users: [editor.id],
      preset: "manage",
    });
    ctx.user = editor;
    const response = await ctx.app.inject({
      method: "DELETE",
      url: "/api/knowledge-files/bulk",
      payload: { ids: [personal.id, shared.id, managed.id] },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      succeeded: [{ id: managed.id, name: managed.filename }],
      failed: [
        { id: personal.id, name: null, error: "File not found" },
        {
          id: shared.id,
          name: shared.filename,
          error: expect.stringContaining("permission"),
        },
      ],
    });
  });

  test("shares an uploaded file with a named user at creation", async ({
    makeMember,
    makeUser,
  }) => {
    const recipient = await makeUser();
    await makeMember(recipient.id, ctx.organizationId);
    const outsider = await makeUser();
    await makeMember(outsider.id, ctx.organizationId);

    const grants = [
      {
        subject: { type: "user" as const, id: recipient.id },
        actions: ["read" as const, "use" as const],
      },
    ];
    const response = await ctx.app.inject({
      method: "POST",
      url: "/api/knowledge-files",
      payload: {
        filename: "notes.txt",
        mimeType: "text/plain",
        content: Buffer.from("Shared at creation").toString("base64"),
        initialGrants: grants,
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    const id = response.json().id;

    expect(
      (
        await ResourcePermissionPolicyModel.find({
          organizationId: ctx.organizationId,
          resource: "knowledgeFile",
          scope: id,
        })
      )?.grants,
    ).toEqual([
      ...grants,
      { subject: { type: "user", id: ctx.user.id }, actions: AUTHOR_ACTIONS },
    ]);

    const scoped = {
      organizationId: ctx.organizationId,
      resource: "knowledgeFile" as const,
      scope: id,
    };
    expect(
      (
        await ResourcePermissions.getEffective({
          ...scoped,
          userId: recipient.id,
        })
      ).grants.map((grant) => grant.action),
    ).toEqual(["read", "use"]);
    expect(
      (
        await ResourcePermissions.getEffective({
          ...scoped,
          userId: outsider.id,
        })
      ).grants,
    ).toEqual([]);
  });
});
