import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import { auth as betterAuth } from "@/auth/better-auth";
import { describe, expect, test } from "@/test";
import { authenticatedRouteApp } from "@/test/authenticated-route-app";
import roomRoutes from "./room.routes";

describe("rooms routes with ARCHESTRA_ROOMS_ENABLED off", () => {
  test("every endpoint answers 404 before authentication", async ({
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    const app = await authenticatedRouteApp({
      organizationId: organization.id,
      routes: [roomRoutes],
    });
    const verifyApiKey = vi.spyOn(betterAuth.api, "verifyApiKey");
    const room = `/api/rooms/${randomUUID()}`;
    const requests = [
      { method: "POST", url: "/api/rooms", payload: { name: "design" } },
      { method: "GET", url: "/api/rooms" },
      { method: "GET", url: "/api/rooms/waiting" },
      { method: "PATCH", url: room, payload: { topic: "plans" } },
      { method: "POST", url: "/api/rooms/join", payload: { inviteCode: "c" } },
      { method: "POST", url: `${room}/messages`, payload: {} },
      { method: "GET", url: `${room}/messages` },
      { method: "POST", url: `${room}/messages/1/close`, payload: {} },
      {
        method: "PUT",
        url: `${room}/files?name=a.txt&clientRequestId=r:0`,
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from("bytes"),
      },
      { method: "GET", url: `${room}/files/${randomUUID()}` },
    ] as const;

    for (const request of requests) {
      // No credentials at all, and a key that is never looked up: a signed-out
      // caller gets the same 404 as anyone, not a 401 that reveals the route.
      for (const headers of [{}, { authorization: "archestra_some_key" }]) {
        const response = await app.inject({
          ...request,
          headers: {
            ...("headers" in request ? request.headers : {}),
            ...headers,
          },
        });
        expect(response.statusCode, `${request.method} ${request.url}`).toBe(
          404,
        );
        expect(response.json().error.message).toBe("Rooms are not enabled");
      }
    }
    expect(verifyApiKey).not.toHaveBeenCalled();
    await app.close();
  });
});
