import { randomUUID } from "node:crypto";
import config from "@/config";
import RoomModel from "@/models/room";
import RoomFileModel from "@/models/room-file";
import RoomMessageModel, {
  RoomFilesNotAttachableError,
} from "@/models/room-message";
import {
  insertWithBytes,
  readRowBytes,
  removeStoredBytes,
} from "@/skills-sandbox/file-storage";
import { ApiError } from "@/types";
import type {
  CreateRoomBody,
  PostRoomMessageBody,
  Room,
  RoomDirectory,
  RoomFile,
  RoomList,
  RoomMessage,
  RoomMessagePage,
  RoomThreadList,
  RoomWaitingList,
  UpdateRoomBody,
} from "@/types/room";

/** Who is calling: every room operation is scoped to both. */
type RoomCaller = { userId: string; organizationId: string };

type RoomMessageRow = NonNullable<
  Awaited<ReturnType<typeof RoomMessageModel.findBySeq>>
>;

/**
 * Rooms: feeds of messages and files that sessions of several people share.
 * Every person of the organization is in every room, with no step to join
 * it: they read it, post to it, change its settings and use its files. A
 * private room is the exception: only the person who made it is in it, and
 * to anyone else it, its messages and its files answer exactly as those of a
 * room that does not exist.
 */
class RoomsService {
  /** Turned on per deployment. */
  get isAvailable(): boolean {
    return config.rooms.enabled;
  }

  async create(params: {
    caller: RoomCaller;
    room: CreateRoomBody;
  }): Promise<Room> {
    const { private: isPrivate, ...settings } = params.room;
    const room = await RoomModel.create({
      ...settings,
      isPrivate,
      organizationId: params.caller.organizationId,
      createdBy: params.caller.userId,
    });
    if (!room) {
      throw new ApiError(
        409,
        `A room named "${params.room.name}" already exists`,
      );
    }
    return room;
  }

  /**
   * Anyone in the room may change its topic, and open it to everyone when it
   * is private: only the person who made a private room is in it.
   */
  async update(params: {
    caller: RoomCaller;
    roomId: string;
    changes: UpdateRoomBody;
  }): Promise<Room> {
    const { nextMessageSeq: _, ...room } = await this.requireRoom(params);
    const { private: isPrivate, ...settings } = params.changes;
    const changes = {
      ...settings,
      ...(isPrivate === false ? { isPrivate } : {}),
    };
    if (Object.keys(changes).length === 0) return room;
    const updated = await RoomModel.update(room.id, changes);
    if (!updated) throw new ApiError(404, "Room not found");
    return updated;
  }

  /**
   * Delete a room with its messages and files. Only the person who made it
   * may: to anyone else in the room that is forbidden, and a room the caller
   * is not in answers as one that does not exist.
   */
  async delete(params: { caller: RoomCaller; roomId: string }): Promise<void> {
    const room = await this.requireRoom(params);
    // The rows go with the room; their stored bytes are removed after.
    const files = await RoomModel.deleteByCreator({
      roomId: room.id,
      ...params.caller,
    });
    if (!files) {
      throw new ApiError(
        403,
        "Only the person who made the room can delete it",
      );
    }
    await removeStoredBytes(
      files.map((file) => ({
        ...file,
        organizationId: params.caller.organizationId,
      })),
    );
  }

  /** The rooms the caller is in, and who the caller is. */
  async list(params: {
    caller: RoomCaller;
    me: RoomList["me"];
  }): Promise<RoomList> {
    const rooms = await RoomModel.findAllForUser(params.caller);
    return {
      me: params.me,
      rooms: rooms.map(({ createdByName: _, createdBy: __, ...room }) => ({
        ...room,
        autoJoin: false as const,
      })),
    };
  }

  /** The same rooms, each with the name of who made it. */
  async listAll(params: { caller: RoomCaller }): Promise<RoomDirectory> {
    const rooms = await RoomModel.findAllForUser(params.caller);
    return {
      rooms: rooms.map(({ createdBy, ...room }) => ({
        ...room,
        mine: createdBy === params.caller.userId,
      })),
    };
  }

  /**
   * Post a message. A retry with the same request id and the same content
   * returns the first message; the same id with other content is a conflict.
   */
  async postMessage(params: {
    caller: RoomCaller;
    roomId: string;
    message: PostRoomMessageBody;
  }): Promise<RoomMessage> {
    const { caller, message } = params;
    const room = await this.requireRoom(params);
    const parent =
      message.replyToSeq === undefined
        ? null
        : await RoomMessageModel.findBySeq({
            roomId: room.id,
            seq: message.replyToSeq,
          });
    if (message.replyToSeq !== undefined && !parent) {
      throw new ApiError(400, "The message to reply to does not exist");
    }
    const request = {
      roomId: room.id,
      userId: caller.userId,
      senderLabel: message.senderLabel,
      body: message.body,
      // A reply goes into the thread of the message it answers: a reply to a
      // reply is kept as a reply to the message that starts that thread.
      replyToSeq: parent ? (parent.replyToSeq ?? parent.seq) : null,
      clientRequestId: message.clientRequestId,
      askUserId: message.askEmail
        ? await this.resolveAskedPerson(room.id, message.askEmail)
        : await this.findAskedPerson({
            roomId: room.id,
            posterId: caller.userId,
            senderLabel: message.senderLabel,
            body: message.body,
          }),
      fileIds: [...new Set(message.fileIds ?? [])],
    };

    const first = await this.findFirstPost(request);
    if (first) return first;

    let appended: { seq: number } | null;
    try {
      appended = await RoomMessageModel.append(request);
    } catch (error) {
      if (error instanceof RoomFilesNotAttachableError) {
        throw new ApiError(
          400,
          "Every file must be one you uploaded to this room and have not attached yet",
        );
      }
      throw error;
    }
    if (!appended) {
      // A concurrent request with the same id committed first.
      const raced = await this.findFirstPost(request);
      if (!raced) throw new Error("Room message request id conflict vanished");
      return raced;
    }

    const [posted] = await this.withFiles([
      await this.requireMessage(room.id, appended.seq),
    ]);
    return posted;
  }

  async listMessages(params: {
    caller: RoomCaller;
    roomId: string;
    after: number;
    limit: number;
    thread?: number;
  }): Promise<RoomMessagePage> {
    const room = await this.requireRoom(params);
    const rows = await RoomMessageModel.findAfter({
      roomId: room.id,
      after: params.after,
      limit: params.limit,
      thread: params.thread,
    });
    return {
      messages: await this.withFiles(rows),
      // The room row was read first: a message that committed since is in
      // the page already, and the head must not trail it.
      head: Math.max(room.nextMessageSeq - 1, rows.at(-1)?.seq ?? 0),
    };
  }

  /** The room's threads, the one with the newest message first. */
  async listThreads(params: {
    caller: RoomCaller;
    roomId: string;
    before?: number;
    limit: number;
  }): Promise<RoomThreadList> {
    const room = await this.requireRoom(params);
    const threads = await RoomMessageModel.findThreads({
      roomId: room.id,
      before: params.before,
      limit: params.limit,
    });
    const starts = await this.withFiles(
      await RoomMessageModel.findBySeqs({
        roomId: room.id,
        seqs: threads.map((thread) => thread.start),
      }),
    );
    return {
      threads: threads.flatMap((thread) => {
        const message = starts.find((start) => start.seq === thread.start);
        return message
          ? [{ message, replies: thread.replies, lastSeq: thread.lastSeq }]
          : [];
      }),
    };
  }

  /** The messages still waiting for the caller, across the caller's rooms. */
  async listWaiting(params: { caller: RoomCaller }): Promise<RoomWaitingList> {
    const rows = await RoomMessageModel.findOpenAsksFor({
      ...params.caller,
      limit: WAITING_MESSAGES_MAX,
    });
    const messages = await this.withFiles(rows);
    return {
      messages: messages.map((message, index) => ({
        roomId: rows[index].roomId,
        roomName: rows[index].roomName,
        ...message,
      })),
    };
  }

  /** Close a message's ask. Only the person it waits for may. */
  async closeAsk(params: {
    caller: RoomCaller;
    roomId: string;
    seq: number;
  }): Promise<RoomMessage> {
    const room = await this.requireRoom(params);
    const message = await this.requireMessage(room.id, params.seq);
    if (!message.askUserId) {
      throw new ApiError(404, "This message asks no one");
    }
    if (message.askUserId !== params.caller.userId) {
      throw new ApiError(403, "Only the person asked can close this");
    }

    // Closing twice is the same as closing once.
    await RoomMessageModel.closeAsk({
      roomId: room.id,
      seq: params.seq,
      userId: params.caller.userId,
    });
    const [closed] = await this.withFiles([
      await this.requireMessage(room.id, params.seq),
    ]);
    return closed;
  }

  /**
   * Store a file for a later message to attach. A retry with the same request
   * id returns the first file.
   */
  async uploadFile(params: {
    caller: RoomCaller;
    roomId: string;
    name: string;
    clientRequestId: string;
    data: Buffer;
  }): Promise<RoomFile> {
    const room = await this.requireRoom(params);
    const { organizationId } = params.caller;
    const stale = await RoomFileModel.deleteUnattachedOlderThan({
      roomId: room.id,
      before: new Date(Date.now() - UNATTACHED_FILE_MAX_AGE_MS),
    });
    await removeStoredBytes(stale.map((file) => ({ ...file, organizationId })));
    const request = {
      roomId: room.id,
      uploadedBy: params.caller.userId,
      clientRequestId: params.clientRequestId,
    };
    // A retried upload stores nothing a second time.
    const file =
      (await RoomFileModel.findByRequest(request)) ??
      (await insertWithBytes(
        {
          organizationId,
          folder: "roomFiles",
          path: [room.id, randomUUID()],
          data: params.data,
        },
        (bytes) =>
          RoomFileModel.createIfNew({
            ...request,
            name: params.name,
            sizeBytes: params.data.byteLength,
            bytes,
          }),
      )) ??
      // Another request with the same id won the insert.
      (await RoomFileModel.findByRequest(request));
    if (!file) throw new Error("A room file upload stored no row");
    return { id: file.id, name: file.name, size: file.sizeBytes };
  }

  /**
   * A file's name and bytes. Until a message attaches it, only its uploader
   * can read it; anyone else gets the answer for a file that does not exist.
   */
  async readFile(params: {
    caller: RoomCaller;
    roomId: string;
    fileId: string;
  }): Promise<{ name: string; bytes: Buffer }> {
    const room = await this.requireRoom(params);
    const file = await RoomFileModel.findById({
      id: params.fileId,
      roomId: room.id,
    });
    if (
      !file ||
      (file.messageId === null && file.uploadedBy !== params.caller.userId)
    ) {
      throw new ApiError(404, "File not found");
    }
    return {
      name: file.name,
      bytes: await readRowBytes({
        ...file,
        organizationId: params.caller.organizationId,
      }),
    };
  }

  /**
   * The room, for someone who is in it. A room that does not exist, one of
   * another organization and a private one someone else made all answer the
   * same.
   */
  private async requireRoom(params: { caller: RoomCaller; roomId: string }) {
    const room = await RoomModel.findForUser({
      roomId: params.roomId,
      ...params.caller,
    });
    if (!room) throw new ApiError(404, "Room not found");
    return room;
  }

  private async requireMessage(
    roomId: string,
    seq: number,
  ): Promise<RoomMessageRow> {
    const message = await RoomMessageModel.findBySeq({ roomId, seq });
    if (!message) throw new ApiError(404, "Message not found");
    return message;
  }

  /**
   * The person in the room an ask names: by email, or by a name only one of
   * them has.
   */
  private async resolveAskedPerson(
    roomId: string,
    emailOrName: string,
  ): Promise<string> {
    const people = await RoomModel.findPeopleByEmailOrName({
      roomId,
      emailOrName,
    });
    const byEmail = people.find(
      (person) => person.email.toLowerCase() === emailOrName.toLowerCase(),
    );
    if (byEmail) return byEmail.id;
    if (people.length === 0) {
      throw new ApiError(404, `No one in this room is "${emailOrName}"`);
    }
    if (people.length > 1) {
      throw new ApiError(
        409,
        `Several people in this room are named "${emailOrName}"; use an email`,
      );
    }
    return people[0].id;
  }

  /**
   * The person a message waits for when it does not name one: the first
   * person in the room it mentions as `@Name` (the name without white space,
   * compared without case). A name several people have is passed over. Never
   * the poster themselves; a session, which posts with a label, may ask its
   * own person.
   */
  private async findAskedPerson(params: {
    roomId: string;
    posterId: string;
    senderLabel: string;
    body: string;
  }): Promise<string | null> {
    const mentions = roomMentions(params.body);
    const people = await RoomModel.findPeopleByHandles({
      roomId: params.roomId,
      handles: mentions,
    });
    for (const mention of mentions) {
      const named = people.filter((person) => person.handle === mention);
      const own = params.senderLabel === "" && named[0]?.id === params.posterId;
      if (named.length === 1 && !own) return named[0].id;
    }
    return null;
  }

  /**
   * The message this poster already posted under the request id, if any. It
   * must carry the same content as the retry does.
   */
  private async findFirstPost(request: {
    roomId: string;
    userId: string;
    clientRequestId: string;
    senderLabel: string;
    body: string;
    replyToSeq: number | null;
    askUserId: string | null;
    fileIds: string[];
  }): Promise<RoomMessage | null> {
    const row = await RoomMessageModel.findByClientRequestId(request);
    if (!row) return null;

    const [first] = await this.withFiles([row]);
    const sameContent =
      row.senderLabel === request.senderLabel &&
      row.body === request.body &&
      row.replyToSeq === request.replyToSeq &&
      row.askUserId === request.askUserId &&
      sameIds(
        first.files.map((file) => file.id),
        request.fileIds,
      );
    if (!sameContent) {
      throw new ApiError(
        409,
        "This request id was already used for a different message",
      );
    }
    return first;
  }

  /** The rows as API messages, with the files each attaches (one query). */
  private async withFiles(rows: RoomMessageRow[]): Promise<RoomMessage[]> {
    const files = await RoomFileModel.findByMessageIds(
      rows.map((row) => row.id),
    );
    return rows.map((row) => ({
      seq: row.seq,
      userName: row.userName,
      senderLabel: row.senderLabel,
      body: row.body,
      replyToSeq: row.replyToSeq,
      files: files
        .filter((file) => file.messageId === row.id)
        .map((file) => ({
          id: file.id,
          name: file.name,
          size: file.sizeBytes,
        })),
      ask:
        row.askUserName === null
          ? null
          : { userName: row.askUserName, closed: row.askClosedAt !== null },
      createdAt: row.createdAt,
    }));
  }
}

export const roomsService = new RoomsService();

// === internal ===

/** How many waiting messages one answer lists. */
const WAITING_MESSAGES_MAX = 200;

/** An upload no message attached within a day is dropped. */
const UNATTACHED_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The most mentions of one message that are looked up. */
const MENTIONS_MAX = 50;

/**
 * The names a message mentions, in order, each once, without case: an `@name`
 * that does not follow a letter or a digit, as the one in an address does.
 */
function roomMentions(body: string): string[] {
  const names = new Set<string>();
  for (const [, name] of body.matchAll(MENTION)) {
    const handle = name.replace(/\.+$/, "").toLowerCase();
    if (handle) names.add(handle);
    if (names.size === MENTIONS_MAX) break;
  }
  return [...names];
}

const MENTION = /(?<![\p{L}\p{N}])@([\p{L}\p{N}_.-]+)/gu;

function sameIds(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((id) => right.includes(id));
}
