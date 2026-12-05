import { and, eq, inArray, isNull, lt } from "drizzle-orm";
import db, { schema } from "@/database";

class RoomFileModel {
  /**
   * Store an upload. When the uploader already used this request id in the
   * room, nothing is written and the first file is returned.
   */
  static async createOrGetExisting(params: {
    roomId: string;
    uploadedBy: string;
    clientRequestId: string;
    name: string;
    data: Buffer;
  }) {
    const [created] = await db
      .insert(schema.roomFilesTable)
      .values({
        ...params,
        sizeBytes: params.data.byteLength,
        storageProvider: "db",
      })
      .onConflictDoNothing({
        target: [
          schema.roomFilesTable.roomId,
          schema.roomFilesTable.uploadedBy,
          schema.roomFilesTable.clientRequestId,
        ],
      })
      .returning(fileColumns);
    if (created) return created;

    const [existing] = await db
      .select(fileColumns)
      .from(schema.roomFilesTable)
      .where(
        and(
          eq(schema.roomFilesTable.roomId, params.roomId),
          eq(schema.roomFilesTable.uploadedBy, params.uploadedBy),
          eq(schema.roomFilesTable.clientRequestId, params.clientRequestId),
        ),
      );
    return existing;
  }

  /** The file with its bytes, when it belongs to the room. */
  static async findById(params: { id: string; roomId: string }) {
    const [file] = await db
      .select()
      .from(schema.roomFilesTable)
      .where(
        and(
          eq(schema.roomFilesTable.id, params.id),
          eq(schema.roomFilesTable.roomId, params.roomId),
        ),
      );
    return file;
  }

  /** What the given messages attach, without the bytes. */
  static async findByMessageIds(messageIds: string[]) {
    if (messageIds.length === 0) return [];
    return db
      .select({ ...fileColumns, messageId: schema.roomFilesTable.messageId })
      .from(schema.roomFilesTable)
      .where(inArray(schema.roomFilesTable.messageId, messageIds))
      .orderBy(schema.roomFilesTable.createdAt, schema.roomFilesTable.id);
  }

  /** Drop the room's uploads that no message attached before the given time. */
  static async deleteUnattachedOlderThan(params: {
    roomId: string;
    before: Date;
  }): Promise<void> {
    await db
      .delete(schema.roomFilesTable)
      .where(
        and(
          eq(schema.roomFilesTable.roomId, params.roomId),
          isNull(schema.roomFilesTable.messageId),
          lt(schema.roomFilesTable.createdAt, params.before),
        ),
      );
  }
}

export default RoomFileModel;

// === internal ===

const fileColumns = {
  id: schema.roomFilesTable.id,
  name: schema.roomFilesTable.name,
  sizeBytes: schema.roomFilesTable.sizeBytes,
};
