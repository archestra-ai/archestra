import { z } from "zod";

/** What a person in a room may set on it besides its name. */
const RoomSettingsSchema = z.object({
  /** What the room is for: its one description. */
  topic: z.string().trim().max(2000),
});

export const RoomSchema = RoomSettingsSchema.extend({
  id: z.string().uuid(),
  name: z.string(),
  /** A private room is available only to the person who made it. */
  private: z.boolean(),
});

export const RoomListSchema = z.object({
  /** Who the caller is here, so a machine learns its own name. */
  me: z.object({ userName: z.string(), email: z.string() }),
  rooms: z.array(
    RoomSchema.extend({
      /**
       * Always false. An archestra CLI from before rooms lost auto-join
       * reads a room that does not say as one with auto-join on, and would
       * tell every session to join it.
       */
      autoJoin: z.literal(false),
    }),
  ),
});

/** The rooms the caller is in, as the Rooms page shows them. */
export const RoomDirectorySchema = z.object({
  rooms: z.array(
    RoomSchema.extend({
      /** Who made the room; null when that person is gone. */
      createdByName: z.string().nullable(),
      /** The caller made the room: only they may delete it. */
      mine: z.boolean(),
    }),
  ),
});

export const CreateRoomBodySchema = RoomSettingsSchema.partial().extend({
  name: z.string().trim().min(1).max(100),
  /** Set when the room is made. Later it can only be opened to everyone. */
  private: z.boolean().optional(),
});

export const UpdateRoomBodySchema = RoomSettingsSchema.partial().extend({
  /**
   * Only `false`: a private room is opened to everyone in the organization.
   * A room that everyone is in is never made private.
   */
  private: z.literal(false).optional(),
});

export const RoomFileSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  size: z.number().int(),
});

export const RoomMessageSchema = z.object({
  seq: z.number().int(),
  userName: z.string(),
  senderLabel: z.string(),
  body: z.string(),
  /** The message that starts its thread; null on one that starts a thread. */
  replyToSeq: z.number().int().nullable(),
  files: z.array(RoomFileSchema),
  /** The person this message waits for, and whether they have answered. */
  ask: z.object({ userName: z.string(), closed: z.boolean() }).nullable(),
  createdAt: z.date(),
});

export const PostRoomMessageBodySchema = z.object({
  /** A retry with the same id and the same content returns the first message. */
  clientRequestId: z.string().min(1).max(200),
  senderLabel: z.string().max(200),
  body: z.string().min(1).max(100_000),
  replyToSeq: z.number().int().positive().optional(),
  fileIds: z.array(z.string().uuid()).max(20).optional(),
  /**
   * Email, or name, of the person in the room this message waits for. Left
   * out, the message waits for the first person it mentions as `@Name`.
   */
  askEmail: z.string().trim().min(1).max(320).optional(),
});

export const ListRoomMessagesQuerySchema = z.object({
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  /** Only this thread: the message with this seq and the replies to it. */
  thread: z.coerce.number().int().positive().optional(),
});

export const ListRoomThreadsQuerySchema = z.object({
  /** Only threads whose last message is before this seq. */
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** A room's threads, the one with the newest message first. */
export const RoomThreadListSchema = z.object({
  threads: z.array(
    z.object({
      /** The message that starts the thread. */
      message: RoomMessageSchema,
      replies: z.number().int(),
      /** Seq of the thread's last message. */
      lastSeq: z.number().int(),
    }),
  ),
});

export const RoomMessagePageSchema = z.object({
  messages: z.array(RoomMessageSchema),
  /** Seq of the room's last message; 0 while it has none. */
  head: z.number().int(),
});

/** The open asks addressed to the caller, across the caller's rooms. */
export const RoomWaitingListSchema = z.object({
  messages: z.array(
    RoomMessageSchema.extend({
      roomId: z.string().uuid(),
      roomName: z.string(),
    }),
  ),
});

export const UploadRoomFileQuerySchema = z.object({
  name: z.string().trim().min(1).max(255),
  /** A retry with the same id returns the first file. */
  clientRequestId: z.string().min(1).max(200),
});

export type Room = z.infer<typeof RoomSchema>;
export type RoomList = z.infer<typeof RoomListSchema>;
export type RoomDirectory = z.infer<typeof RoomDirectorySchema>;
export type CreateRoomBody = z.infer<typeof CreateRoomBodySchema>;
export type UpdateRoomBody = z.infer<typeof UpdateRoomBodySchema>;
export type RoomFile = z.infer<typeof RoomFileSchema>;
export type RoomMessage = z.infer<typeof RoomMessageSchema>;
export type RoomMessagePage = z.infer<typeof RoomMessagePageSchema>;
export type RoomThreadList = z.infer<typeof RoomThreadListSchema>;
export type RoomWaitingList = z.infer<typeof RoomWaitingListSchema>;
export type PostRoomMessageBody = z.infer<typeof PostRoomMessageBodySchema>;
