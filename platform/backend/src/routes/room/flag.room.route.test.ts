import { randomUUID } from "node:crypto";
import { describe, expect, test } from "@/test";
import { authenticatedRouteApp } from "@/test/authenticated-route-app";
import roomRoutes from "./room.routes";

describe("rooms routes with ARCHESTRA_ROOMS_ENABLED off", () => {
  test("every address answers as one that does not exist", async ({
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    const app = await authenticatedRouteApp({
      organizationId: organization.id,
      routes: [roomRoutes],
    });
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
      { method: "GET", url: `${room}/files/${randomUUID()}` },
    ] as const;

    for (const request of requests) {
      const response = await app.inject(request);
      // The same answer as an address no route was ever written for.
      const unknown = await app.inject({
        ...request,
        url: request.url.replace("/api/rooms", "/api/no-such-thing"),
      });
      expect(response.statusCode, `${request.method} ${request.url}`).toBe(
        unknown.statusCode,
      );
      expect(response.body).toBe(
        unknown.body.replaceAll("/api/no-such-thing", "/api/rooms"),
      );
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
    }
    await app.close();
  });
});
