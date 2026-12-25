import { and, eq, inArray, isNotNull, isNull, lt, ne } from "drizzle-orm";
import db, { schema, type Transaction } from "@/database";
import type { StoredBytes } from "@/types";

class RoomFileModel {
  /**
   * Store an upload. Null when the uploader already used this request id in
   * the room: then nothing is written ({@link findByRequest} has the file).
   */
  static async createIfNew(params: {
    roomId: string;
    uploadedBy: string;
    clientRequestId: string;
    name: string;
    sizeBytes: number;
    bytes: StoredBytes;
  }) {
    const { bytes, ...row } = params;
    const [created] = await db
      .insert(schema.roomFilesTable)
      .values({ ...row, ...bytes })
      .onConflictDoNothing({
        target: [
          schema.roomFilesTable.roomId,
          schema.roomFilesTable.uploadedBy,
          schema.roomFilesTable.clientRequestId,
        ],
      })
      .returning(fileColumns);
    return created ?? null;
  }

  /** The file the uploader stored in the room under a request id. */
  static async findByRequest(params: {
    roomId: string;
    uploadedBy: string;
    clientRequestId: string;
  }) {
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
    return existing ?? null;
  }

  /** Where the room's files stored outside Postgres are. */
  static async findExternalBytesByRoom(roomId: string, tx: Transaction) {
    return tx
      .select(storedBytesColumns)
      .from(schema.roomFilesTable)
      .where(
        and(
          eq(schema.roomFilesTable.roomId, roomId),
          ne(schema.roomFilesTable.storageProvider, "db"),
          isNotNull(schema.roomFilesTable.objectKey),
        ),
      );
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

  /**
   * Drop the room's uploads that no message attached before the given time.
   * Returns where their bytes were, for the caller to remove.
   */
  static async deleteUnattachedOlderThan(params: {
    roomId: string;
    before: Date;
  }) {
    return db
      .delete(schema.roomFilesTable)
      .where(
        and(
          eq(schema.roomFilesTable.roomId, params.roomId),
          isNull(schema.roomFilesTable.messageId),
          lt(schema.roomFilesTable.createdAt, params.before),
        ),
      )
      .returning(storedBytesColumns);
  }
}

export default RoomFileModel;

// === internal ===

const fileColumns = {
  id: schema.roomFilesTable.id,
  name: schema.roomFilesTable.name,
  sizeBytes: schema.roomFilesTable.sizeBytes,
};

/** The columns that say where a room file's bytes are. */
const storedBytesColumns = {
  storageProvider: schema.roomFilesTable.storageProvider,
  objectKey: schema.roomFilesTable.objectKey,
  blobProviderId: schema.roomFilesTable.blobProviderId,
};
