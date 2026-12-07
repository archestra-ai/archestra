import { randomBytes } from "node:crypto";
import config from "@/config";
import RoomModel from "@/models/room";
import RoomFileModel from "@/models/room-file";
import RoomMemberModel from "@/models/room-member";
import RoomMessageModel, {
  RoomFilesNotAttachableError,
} from "@/models/room-message";
import { readRowBytes } from "@/skills-sandbox/file-storage";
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
 * Every person of the organization sees every room and its invite code,
 * except a private room: that one is for the person who made it, and to
 * anyone else it does not exist. What is in a room is for its members only:
 * to anyone else its messages and files answer exactly as those of a room
 * that does not exist.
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
      inviteCode: randomBytes(INVITE_CODE_BYTES).toString("base64url"),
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
   * Any member may change the room's topic, intro, reminder interval and
   * auto-join.
   */
  async update(params: {
    caller: RoomCaller;
    roomId: string;
    changes: UpdateRoomBody;
  }): Promise<Room> {
    const { nextMessageSeq: _, ...room } = await this.requireRoom(params);
    if (Object.keys(params.changes).length === 0) return room;
    const updated = await RoomModel.update(room.id, params.changes);
    if (!updated) throw new ApiError(404, "Room not found");
    return updated;
  }

  async list(params: {
    caller: RoomCaller;
    me: RoomList["me"];
  }): Promise<RoomList> {
    const rooms = await RoomModel.findAllForMember(params.caller);
    const members = await RoomMemberModel.findNamesByRoomIds(
      rooms.map((room) => room.id),
    );
    return {
      me: params.me,
      rooms: rooms.map((room) => ({
        ...room,
        members: members
          .filter((member) => member.roomId === room.id)
          .map((member) => member.name),
      })),
    };
  }

  /**
   * Every room of the organization the caller may join, with its invite
   * code: any person of the organization may seat their sessions in any room
   * that is not private, and in the private rooms they made.
   */
  async listAll(params: { caller: RoomCaller }): Promise<RoomDirectory> {
    return {
      rooms: await RoomModel.findAllForOrganization({
        organizationId: params.caller.organizationId,
        privateOf: params.caller.userId,
      }),
    };
  }

  /**
   * Become a member of the room an invite code opens. Joining again changes
   * nothing. A code of another organization's room, and one of a private
   * room someone else made, answer as an unknown one.
   */
  async join(params: {
    caller: RoomCaller;
    inviteCode: string;
  }): Promise<Room> {
    const found = await RoomModel.findByInviteCode({
      organizationId: params.caller.organizationId,
      inviteCode: params.inviteCode,
    });
    if (!found) throw new ApiError(404, "Room not found");
    const { createdBy, ...room } = found;
    if (room.private && createdBy !== params.caller.userId) {
      throw new ApiError(404, "Room not found");
    }

    await RoomMemberModel.add({
      roomId: room.id,
      userId: params.caller.userId,
    });
    return room;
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
    const request = {
      roomId: room.id,
      userId: caller.userId,
      senderLabel: message.senderLabel,
      body: message.body,
      replyToSeq: message.replyToSeq ?? null,
      clientRequestId: message.clientRequestId,
      askUserId: message.askEmail
        ? await this.resolveAskedMember(room.id, message.askEmail)
        : null,
      fileIds: [...new Set(message.fileIds ?? [])],
    };

    // A reply goes into the thread of the message it answers: a reply to a
    // reply is kept as a reply to the message that starts that thread.
    if (request.replyToSeq !== null) {
      const parent = await RoomMessageModel.findBySeq({
        roomId: room.id,
        seq: request.replyToSeq,
      });
      if (!parent) {
        throw new ApiError(400, "The message to reply to does not exist");
      }
      request.replyToSeq = parent.replyToSeq ?? parent.seq;
    }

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

  /** Close a message's ask. Only the member it waits for may. */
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
    await RoomFileModel.deleteUnattachedOlderThan({
      roomId: room.id,
      before: new Date(Date.now() - UNATTACHED_FILE_MAX_AGE_MS),
    });
    const file = await RoomFileModel.createOrGetExisting({
      roomId: room.id,
      uploadedBy: params.caller.userId,
      clientRequestId: params.clientRequestId,
      name: params.name,
      data: params.data,
    });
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
    return { name: file.name, bytes: await readRowBytes(file) };
  }

  /**
   * The room, for one of its members. A room that does not exist, one of
   * another organization and one the caller is not in all answer the same.
   */
  private async requireRoom(params: { caller: RoomCaller; roomId: string }) {
    const room = await RoomModel.findForMember({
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

  /** The member an ask names: by email, or by a name only one member has. */
  private async resolveAskedMember(
    roomId: string,
    emailOrName: string,
  ): Promise<string> {
    const members = await RoomMemberModel.findByEmailOrName({
      roomId,
      emailOrName,
    });
    const byEmail = members.find(
      (member) => member.email.toLowerCase() === emailOrName.toLowerCase(),
    );
    if (byEmail) return byEmail.id;
    if (members.length === 0) {
      throw new ApiError(404, `No member of this room is "${emailOrName}"`);
    }
    if (members.length > 1) {
      throw new ApiError(
        409,
        `Several members of this room are named "${emailOrName}"; use an email`,
      );
    }
    return members[0].id;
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

/** 192 random bits: an invite code cannot be guessed. */
const INVITE_CODE_BYTES = 24;

/** How many waiting messages one answer lists. */
const WAITING_MESSAGES_MAX = 200;

/** An upload no message attached within a day is dropped. */
const UNATTACHED_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function sameIds(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((id) => right.includes(id));
}
