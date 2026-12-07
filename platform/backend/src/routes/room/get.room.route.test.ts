import { vi } from "vitest";
import { auth as betterAuth } from "@/auth/better-auth";
import AuditLogModel from "@/models/audit-log";
import { describe, expect, test } from "@/test";
import { useRoomTestApp } from "@/test/room-route-app";
import { drainBackgroundWork } from "@/utils/background-work";

describe("GET /api/rooms", () => {
  const ctx = useRoomTestApp();

  test("lists the rooms that are not private and the private ones the caller made, with who is in each, and says who the caller is", async () => {
    const shared = await ctx.makeRoom({ name: "shared" });
    await ctx.makeRoom({ name: "alice-only", private: true });
    const bobOnly = (
      await ctx.app.inject({
        method: "POST",
        url: "/api/rooms",
        headers: ctx.as(ctx.bob),
        payload: { name: "bob-only", private: true },
      })
    ).json().id;

    const response = await ctx.app.inject({
      method: "GET",
      url: "/api/rooms",
      headers: ctx.as(ctx.bob),
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      me: { userName: "Bob", email: ctx.bob.email },
      rooms: [
        {
          id: bobOnly,
          name: "bob-only",
          topic: "",
          intro: "",
          remindEvery: 5,
          autoJoin: true,
          private: true,
          members: ["Bob"],
        },
        {
          id: shared,
          name: "shared",
          topic: "",
          intro: "",
          remindEvery: 5,
          autoJoin: true,
          private: false,
          members: ["Alice", "Bob"],
        },
      ],
    });
  });

  test("an API key reaches every rooms route as the user who owns it", async () => {
    // No session: the real middleware resolves the key to its owner.
    vi.spyOn(betterAuth.api, "verifyApiKey").mockImplementation((async ({
      body,
    }: {
      body: { key: string };
    }) =>
      body.key === "archestra_bobs_key"
        ? { valid: true, error: null, key: { referenceId: ctx.bob.id } }
        : {
            valid: false,
            error: { message: "Invalid", code: "INVALID" },
            key: null,
          }) as unknown as typeof betterAuth.api.verifyApiKey);
    const headers = { authorization: "archestra_bobs_key" };
    const call = (
      method: "GET" | "POST" | "PUT",
      url: string,
      payload?: object,
    ) => ctx.app.inject({ method, url, headers, payload });

    const created = await call("POST", "/api/rooms", { name: "by-key" });
    expect(created.statusCode, created.body).toBe(200);
    const room = `/api/rooms/${created.json().id}`;

    const listed = await call("GET", "/api/rooms");
    expect(listed.json()).toEqual({
      me: { userName: "Bob", email: ctx.bob.email },
      rooms: [{ ...created.json(), members: ["Alice", "Bob"] }],
    });

    const updated = await ctx.app.inject({
      method: "PATCH",
      url: room,
      headers,
      payload: { topic: "Reached with a key" },
    });
    expect(updated.statusCode, updated.body).toBe(200);

    const all = await call("GET", "/api/rooms/all");
    expect(all.statusCode, all.body).toBe(200);
    expect(all.json().rooms).toHaveLength(1);

    const uploaded = await ctx.app.inject({
      method: "PUT",
      url: `${room}/files?name=notes.txt&clientRequestId=r1:0`,
      headers: { ...headers, "content-type": "application/octet-stream" },
      payload: Buffer.from("notes"),
    });
    expect(uploaded.statusCode, uploaded.body).toBe(200);

    const posted = await call("POST", `${room}/messages`, {
      clientRequestId: "r1",
      senderLabel: "swift-fox",
      body: "can you look?",
      fileIds: [uploaded.json().id],
      askEmail: ctx.bob.email,
    });
    expect(posted.statusCode, posted.body).toBe(200);

    const read = await call("GET", `${room}/messages?after=0&limit=10`);
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json().messages).toHaveLength(1);

    const waiting = await call("GET", "/api/rooms/waiting");
    expect(waiting.statusCode, waiting.body).toBe(200);
    expect(waiting.json().messages).toHaveLength(1);

    const closed = await call("POST", `${room}/messages/1/close`, {});
    expect(closed.statusCode, closed.body).toBe(200);

    const downloaded = await call("GET", `${room}/files/${uploaded.json().id}`);
    expect(downloaded.statusCode).toBe(200);
    expect(downloaded.rawPayload.toString()).toBe("notes");

    // A key nobody owns is not let in.
    const stranger = await ctx.app.inject({
      method: "GET",
      url: "/api/rooms",
      headers: { authorization: "archestra_unknown_key" },
    });
    expect(stranger.statusCode).toBe(401);

    // Rooms are not audited.
    await drainBackgroundWork();
    const audit = await AuditLogModel.findPaginated({
      organizationId: ctx.organizationId,
      limit: 10,
      offset: 0,
    });
    expect(audit.data).toEqual([]);
  });
});
