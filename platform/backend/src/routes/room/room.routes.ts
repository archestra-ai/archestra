import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import config from "@/config";
import { roomsService } from "@/services/rooms";
import {
  ApiError,
  constructResponseSchema,
  DeleteObjectResponseSchema,
} from "@/types";
import {
  CreateRoomBodySchema,
  ListRoomMessagesQuerySchema,
  ListRoomThreadsQuerySchema,
  PostRoomMessageBodySchema,
  RoomDirectorySchema,
  RoomFileSchema,
  RoomListSchema,
  RoomMessagePageSchema,
  RoomThreadListSchema,
  RoomMessageSchema,
  RoomSchema,
  RoomWaitingListSchema,
  UpdateRoomBodySchema,
  UploadRoomFileQuerySchema,
} from "@/types/room";

const roomRoutes: FastifyPluginAsyncZod = async (fastify) => {
  // Internal: every route is hidden from the API reference (`hide`), so the
  // generated client has no functions for them.
  // No route exists unless the deployment turns rooms on: a disabled
  // deployment answers these addresses as it answers any unknown one.
  if (!roomsService.isAvailable) return;

  // Rooms are for people: a service account has no user to be in one.
  fastify.addHook("preHandler", async (request) => {
    if (request.authMethod === "service_account") {
      throw new ApiError(403, "Rooms are for user accounts");
    }
  });

  // A file arrives as its raw bytes, held in memory up to the route's limit.
  fastify.addContentTypeParser(
    "application/octet-stream",
    { parseAs: "buffer" },
    (_request, body, done) => done(null, body),
  );

  fastify.post(
    "/api/rooms",
    {
      schema: {
        operationId: RouteId.CreateRoom,
        hide: true,
        description:
          "Create a room. Every person of the organization is in it, unless it is private: then only the caller is. Fails with 409 when the organization already has a room of that name.",
        tags: ["Rooms"],
        body: CreateRoomBodySchema,
        response: constructResponseSchema(RoomSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await roomsService.create({
          caller: callerOf(request),
          room: request.body,
        }),
      ),
  );

  fastify.get(
    "/api/rooms",
    {
      schema: {
        operationId: RouteId.GetRooms,
        hide: true,
        description:
          "List the rooms the caller is in, and who the caller is: every room of the organization that is not private, and the private ones the caller made",
        tags: ["Rooms"],
        response: constructResponseSchema(RoomListSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await roomsService.list({
          caller: callerOf(request),
          me: { userName: request.user.name, email: request.user.email },
        }),
      ),
  );

  // The static paths are registered ahead of the `:roomId` routes they
  // sit beside.
  fastify.get(
    "/api/rooms/all",
    {
      schema: {
        operationId: RouteId.GetAllRooms,
        hide: true,
        description:
          "List every room of the organization, without the private rooms other people made, each with the name of who made it",
        tags: ["Rooms"],
        response: constructResponseSchema(RoomDirectorySchema),
      },
    },
    async (request, reply) =>
      reply.send(await roomsService.listAll({ caller: callerOf(request) })),
  );

  fastify.get(
    "/api/rooms/waiting",
    {
      schema: {
        operationId: RouteId.GetRoomsWaiting,
        hide: true,
        description:
          "List the messages still waiting for the caller, across the rooms the caller is in",
        tags: ["Rooms"],
        response: constructResponseSchema(RoomWaitingListSchema),
      },
    },
    async (request, reply) =>
      reply.send(await roomsService.listWaiting({ caller: callerOf(request) })),
  );

  fastify.patch(
    "/api/rooms/:roomId",
    {
      schema: {
        operationId: RouteId.UpdateRoom,
        hide: true,
        description:
          "Change a room's topic, or open a private room to everyone. Anyone in the room may.",
        tags: ["Rooms"],
        params: RoomParamsSchema,
        body: UpdateRoomBodySchema,
        response: constructResponseSchema(RoomSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await roomsService.update({
          caller: callerOf(request),
          roomId: request.params.roomId,
          changes: request.body,
        }),
      ),
  );

  fastify.delete(
    "/api/rooms/:roomId",
    {
      schema: {
        operationId: RouteId.DeleteRoom,
        hide: true,
        description:
          "Delete a room with its messages and files. Only the person who made it may.",
        tags: ["Rooms"],
        params: RoomParamsSchema,
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async (request, reply) => {
      await roomsService.delete({
        caller: callerOf(request),
        roomId: request.params.roomId,
      });
      return reply.send({ success: true });
    },
  );

  fastify.post(
    "/api/rooms/:roomId/messages",
    {
      schema: {
        operationId: RouteId.PostRoomMessage,
        hide: true,
        description:
          "Post a message to a room. It waits for the first person in the room it mentions as @Name. A retry with the same clientRequestId and the same content returns the first message; the same id with other content fails with 409.",
        tags: ["Rooms"],
        params: RoomParamsSchema,
        body: PostRoomMessageBodySchema,
        response: constructResponseSchema(RoomMessageSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await roomsService.postMessage({
          caller: callerOf(request),
          roomId: request.params.roomId,
          message: request.body,
        }),
      ),
  );

  fastify.get(
    "/api/rooms/:roomId/messages",
    {
      schema: {
        operationId: RouteId.GetRoomMessages,
        hide: true,
        description:
          "Read a room's messages after a sequence number, oldest first, with the sequence number of its last message. With thread, only the message that starts that thread and the replies to it.",
        tags: ["Rooms"],
        params: RoomParamsSchema,
        querystring: ListRoomMessagesQuerySchema,
        response: constructResponseSchema(RoomMessagePageSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await roomsService.listMessages({
          caller: callerOf(request),
          roomId: request.params.roomId,
          ...request.query,
        }),
      ),
  );

  fastify.get(
    "/api/rooms/:roomId/threads",
    {
      schema: {
        operationId: RouteId.GetRoomThreads,
        hide: true,
        description:
          "List a room's threads, the one with the newest message first: the message that starts each, how many replies it has, and the sequence number of its last message",
        tags: ["Rooms"],
        params: RoomParamsSchema,
        querystring: ListRoomThreadsQuerySchema,
        response: constructResponseSchema(RoomThreadListSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await roomsService.listThreads({
          caller: callerOf(request),
          roomId: request.params.roomId,
          ...request.query,
        }),
      ),
  );

  fastify.post(
    "/api/rooms/:roomId/messages/:seq/close",
    {
      schema: {
        operationId: RouteId.CloseRoomMessageAsk,
        hide: true,
        description:
          "Close the ask of a message. Only the person the message waits for may.",
        tags: ["Rooms"],
        params: RoomParamsSchema.extend({
          seq: z.coerce.number().int().positive(),
        }),
        response: constructResponseSchema(RoomMessageSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await roomsService.closeAsk({
          caller: callerOf(request),
          roomId: request.params.roomId,
          seq: request.params.seq,
        }),
      ),
  );

  fastify.put(
    "/api/rooms/:roomId/files",
    {
      bodyLimit: config.rooms.maxFileBytes,
      schema: {
        operationId: RouteId.UploadRoomFile,
        hide: true,
        description:
          "Upload a file to a room as raw bytes (Content-Type: application/octet-stream), for a message to attach. A retry with the same clientRequestId returns the first file.",
        tags: ["Rooms"],
        params: RoomParamsSchema,
        querystring: UploadRoomFileQuerySchema,
        response: constructResponseSchema(RoomFileSchema),
      },
    },
    async (request, reply) => {
      if (!Buffer.isBuffer(request.body)) {
        throw new ApiError(
          415,
          "Send the file's bytes with Content-Type: application/octet-stream",
        );
      }
      return reply.send(
        await roomsService.uploadFile({
          caller: callerOf(request),
          roomId: request.params.roomId,
          name: request.query.name,
          clientRequestId: request.query.clientRequestId,
          data: request.body,
        }),
      );
    },
  );

  fastify.get(
    "/api/rooms/:roomId/files/:fileId",
    {
      schema: {
        operationId: RouteId.GetRoomFile,
        hide: true,
        description:
          "Download a room file. Until a message attaches it, only its uploader can.",
        tags: ["Rooms"],
        params: RoomParamsSchema.extend({ fileId: z.string().uuid() }),
      },
    },
    async (request, reply) => {
      const file = await roomsService.readFile({
        caller: callerOf(request),
        roomId: request.params.roomId,
        fileId: request.params.fileId,
      });
      // The bytes came from another person's machine: always a download,
      // never rendered, never sniffed, and inert if a browser opens them.
      return reply
        .header("Content-Type", "application/octet-stream")
        .header("X-Content-Type-Options", "nosniff")
        .header(
          "Content-Disposition",
          // RFC 6266: an ASCII fallback plus the UTF-8 form modern clients
          // prefer, so non-ASCII filenames survive the download intact.
          `attachment; filename="${file.name.replace(/[^\x20-\x7e]|"/g, "_")}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        )
        .header("Content-Security-Policy", "default-src 'none'; sandbox")
        .send(file.bytes);
    },
  );
};

export default roomRoutes;

// === internal ===

const RoomParamsSchema = z.object({ roomId: z.string().uuid() });

function callerOf(request: { user: { id: string }; organizationId: string }) {
  return { userId: request.user.id, organizationId: request.organizationId };
}
