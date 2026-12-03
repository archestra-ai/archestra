import type { LightMyRequestResponse } from "fastify";
import { afterEach } from "vitest";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import roomRoutes from "@/routes/room/room.routes";
import type { User } from "@/types";
import { authenticatedRouteApp, USER_HEADER } from "./authenticated-route-app";
import { overrideConfig } from "./config";
import { beforeEach } from "./fixtures";

type PostedMessage = {
  clientRequestId?: string;
  senderLabel?: string;
  body: string;
  replyToSeq?: number;
  fileIds?: string[];
  askEmail?: string;
};

export interface RoomTestApp {
  app: FastifyInstanceWithZod;
  organizationId: string;
  /** Two members of the organization. */
  alice: User;
  bob: User;
  /** The headers that make a request act as the user. */
  as(user: { id: string }): Record<string, string>;
  /** A room `alice` created, which `bob` joined when asked. */
  makeRoom(options?: { name?: string; withBob?: boolean }): Promise<string>;
  join(
    user: { id: string },
    inviteCode: string,
  ): Promise<LightMyRequestResponse>;
  post(
    user: { id: string },
    roomId: string,
    message: PostedMessage,
  ): Promise<LightMyRequestResponse>;
  upload(
    user: { id: string },
    roomId: string,
    file: { name: string; data: Buffer; clientRequestId?: string },
  ): Promise<LightMyRequestResponse>;
}

/**
 * Registers hooks that boot the rooms routes, turned on, behind the real
 * authentication middleware, with two members of a fresh organization. Call
 * at describe level; the fields are (re)populated before each test.
 */
export function useRoomTestApp(): RoomTestApp {
  overrideConfig({ rooms: { enabled: true } });
  let requestCount = 0;

  // populated by the beforeEach below, before any test body runs
  const state = {} as Pick<
    RoomTestApp,
    "app" | "organizationId" | "alice" | "bob"
  >;
  const helpers: Omit<RoomTestApp, keyof typeof state> = {
    as: (user) => ({ [USER_HEADER]: user.id }),
    async makeRoom(options = {}) {
      const created = await ctx.app.inject({
        method: "POST",
        url: "/api/rooms",
        headers: ctx.as(ctx.alice),
        payload: { name: options.name ?? "design" },
      });
      const room: { id: string; inviteCode: string } = created.json();
      if (options.withBob) await ctx.join(ctx.bob, room.inviteCode);
      return room.id;
    },
    join: (user, inviteCode) =>
      ctx.app.inject({
        method: "POST",
        url: "/api/rooms/join",
        headers: ctx.as(user),
        payload: { inviteCode },
      }),
    post: (user, roomId, message) =>
      ctx.app.inject({
        method: "POST",
        url: `/api/rooms/${roomId}/messages`,
        headers: ctx.as(user),
        payload: {
          clientRequestId: `request-${++requestCount}`,
          senderLabel: "session-1",
          ...message,
        },
      }),
    upload: (user, roomId, file) =>
      ctx.app.inject({
        method: "PUT",
        url: `/api/rooms/${roomId}/files`,
        query: {
          name: file.name,
          clientRequestId: file.clientRequestId ?? `upload-${++requestCount}`,
        },
        headers: {
          ...ctx.as(user),
          "content-type": "application/octet-stream",
        },
        payload: file.data,
      }),
  };
  const ctx: RoomTestApp = Object.assign(state, helpers);

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    ctx.organizationId = (await makeOrganization()).id;
    ctx.alice = await makeUser({ name: "Alice" });
    ctx.bob = await makeUser({ name: "Bob" });
    await makeMember(ctx.alice.id, ctx.organizationId);
    await makeMember(ctx.bob.id, ctx.organizationId);
    ctx.app = await authenticatedRouteApp({
      organizationId: ctx.organizationId,
      routes: [roomRoutes],
      auditLog: true,
    });
  });

  afterEach(async () => {
    await ctx.app.close();
  });

  return ctx;
}
