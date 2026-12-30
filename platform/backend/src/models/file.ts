import { and, asc, count, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import {
  ownerColumnsFromUserId,
  userIdFromOwnerColumns,
} from "@/auth/service-account-user-id";
import db, { schema, type Transaction } from "@/database";
import type {
  PersistedFile,
  SandboxArtifactRow,
  SkillSandboxFileStorageProvider,
} from "@/types";
import { normalizeByteaField } from "@/utils/normalize-bytea";
import { ownedBy, ownerColumnValues } from "./principal-owner";

type PersistedFileMeta = {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: Date;
  projectId: string | null;
};

const artifactColumns = {
  id: schema.filesTable.id,
  filename: schema.filesTable.filename,
  mimeType: schema.filesTable.mimeType,
  sizeBytes: schema.filesTable.sizeBytes,
  createdAt: schema.filesTable.createdAt,
  storageProvider: schema.filesTable.storageProvider,
  objectKey: schema.filesTable.objectKey,
  blobProviderId: schema.filesTable.blobProviderId,
  projectId: schema.filesTable.projectId,
} as const;

/**
 * Row CRUD for persistent user files (`files` table). Bytes live behind the
 * object-store seam; the orchestration that writes bytes then inserts the
 * row (with rollback) lives in `FileStore`, so this model is pure data access.
 */
class FileModel {
  /**
   * Insert one row whose bytes have already been persisted by `FileStore`. A
   * duplicate filename in the owner scope (the partial unique indexes) surfaces
   * as {@link FileNameExistsError}.
   */
  static async insertRow(params: {
    organizationId: string;
    /** Author — whoever produced the file. */
    userId: string;
    /** Owning project; null = the author's own file. */
    projectId: string | null;
    conversationId: string | null;
    /** Owning MCP App; null = not an app file. Scope is (app, author). */
    appId?: string | null;
    /** Producing sandbox — provenance only. */
    sandboxId?: string | null;
    filename: string;
    mimeType: string;
    sizeBytes: number;
    storageProvider: SkillSandboxFileStorageProvider;
    /** Bytes when storageProvider = 'db'; null when objectKey is set. */
    data: Buffer | null;
    objectKey: string | null;
    /** The blob provider holding the bytes; omitted when they are inline. */
    blobProviderId?: string | null;
  }): Promise<PersistedFile> {
    let row: FileRow | undefined;
    try {
      [row] = await db
        .insert(schema.filesTable)
        .values({
          organizationId: params.organizationId,
          ...ownerColumnsFromUserId(params.userId),
          projectId: params.projectId,
          conversationId: params.conversationId,
          appId: params.appId ?? null,
          sandboxId: params.sandboxId ?? null,
          filename: params.filename,
          mimeType: params.mimeType,
          sizeBytes: params.sizeBytes,
          data: params.data,
          storageProvider: params.storageProvider,
          objectKey: params.objectKey,
          blobProviderId: params.blobProviderId ?? null,
        })
        .returning();
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new FileNameExistsError(params.filename);
      }
      throw error;
    }
    if (!row) throw new Error("failed to insert file");
    return toPersistedFile(row);
  }

  /**
   * Swap a file's storage pointer + content metadata in place (edit_file),
   * keeping the same id and filename. Byte I/O is the caller's job
   * ({@link FileStore.update} writes the new bytes and purges the old); this is
   * the row write only. Org-scoped as defense-in-depth. Returns null if the row
   * no longer exists.
   */
  static async updateContent(params: {
    id: string;
    organizationId: string;
    storageProvider: PersistedFile["storageProvider"];
    objectKey: string | null;
    blobProviderId: string | null;
    data: Buffer | null;
    mimeType: string;
    sizeBytes: number;
  }): Promise<PersistedFile | null> {
    const [row] = await db
      .update(schema.filesTable)
      .set({
        data: params.data,
        storageProvider: params.storageProvider,
        objectKey: params.objectKey,
        blobProviderId: params.blobProviderId,
        mimeType: params.mimeType,
        sizeBytes: params.sizeBytes,
      })
      .where(
        and(
          eq(schema.filesTable.id, params.id),
          eq(schema.filesTable.organizationId, params.organizationId),
        ),
      )
      .returning();
    return row ? toPersistedFile(row) : null;
  }

  static async findById(id: string): Promise<PersistedFile | null> {
    const [row] = await db
      .select()
      .from(schema.filesTable)
      .where(eq(schema.filesTable.id, id));
    return row ? toPersistedFile(row) : null;
  }

  /**
   * A user's headless (no-project, no-conversation) file by name. The orphan
   * unique index makes the match at most one. Used so a headless `save_file`
   * with `overwrite` can replace the file it created on a previous run instead
   * of dead-ending on the orphan name collision.
   */
  static async findOrphanByName(params: {
    organizationId: string;
    userId: string;
    filename: string;
  }): Promise<PersistedFile | null> {
    const [row] = await db
      .select()
      .from(schema.filesTable)
      .where(
        and(
          eq(schema.filesTable.organizationId, params.organizationId),
          ownedBy(schema.filesTable, params.userId),
          eq(schema.filesTable.filename, params.filename),
          isNull(schema.filesTable.projectId),
          isNull(schema.filesTable.conversationId),
          // mirrors the orphan partial unique index: an app's files are their
          // own namespace and must not be reachable as this user's orphans.
          isNull(schema.filesTable.appId),
        ),
      );
    return row ? toPersistedFile(row) : null;
  }

  /**
   * One of a viewer's app files by exact name. The partial unique index on
   * `(user_id, app_id, filename)` makes the match at most one — the app
   * counterpart of {@link findOrphanByName}, so an app's `save_file` with
   * `overwrite` replaces its own earlier file.
   */
  static async findAppFileByName(params: {
    organizationId: string;
    userId: string;
    appId: string;
    filename: string;
  }): Promise<PersistedFile | null> {
    const [row] = await db
      .select()
      .from(schema.filesTable)
      .where(
        and(
          eq(schema.filesTable.organizationId, params.organizationId),
          ownedBy(schema.filesTable, params.userId),
          eq(schema.filesTable.appId, params.appId),
          eq(schema.filesTable.filename, params.filename),
        ),
      );
    return row ? toPersistedFile(row) : null;
  }

  /**
   * One project file by exact name. The partial unique index on
   * `(project_id, filename)` makes the match at most one. Used to resolve a
   * project's reserved files (e.g. `instructions.md`) by name without going
   * through the listing path.
   */
  static async findByProjectAndName(params: {
    organizationId: string;
    projectId: string;
    filename: string;
  }): Promise<PersistedFile | null> {
    const [row] = await db
      .select()
      .from(schema.filesTable)
      .where(
        and(
          eq(schema.filesTable.organizationId, params.organizationId),
          eq(schema.filesTable.projectId, params.projectId),
          eq(schema.filesTable.filename, params.filename),
        ),
      );
    return row ? toPersistedFile(row) : null;
  }

  /**
   * Make another person the author of the files someone (a person, or a
   * service account by the id it acts under) wrote in a project. Files go
   * with their author's account, so this keeps the project's files when that
   * account is deleted.
   */
  static async reassignProjectAuthor(params: {
    projectId: string;
    fromUserId: string;
    toUserId: string;
  }): Promise<void> {
    await db
      .update(schema.filesTable)
      .set({ userId: params.toUserId, serviceAccountId: null })
      .where(
        and(
          eq(schema.filesTable.projectId, params.projectId),
          ownedBy(schema.filesTable, params.fromUserId),
        ),
      );
  }

  /**
   * Before an author's account is deleted: give the files they wrote in
   * projects owned by someone else to each project's owner. Files go with
   * their author's account, and a project must not lose files because one of
   * the people who wrote in it left. Files in the author's own projects are
   * left alone; those move, or go, with the project.
   */
  static async keepProjectFiles(params: {
    /** A person, or a service account by the id it acts under. */
    authorId: string;
    tx: Transaction;
  }): Promise<void> {
    const author = ownerColumnValues(params.authorId);
    await params.tx.execute(sql`
      UPDATE files
      SET user_id = project.user_id,
        service_account_id = project.owner_service_account_id
      FROM projects project
      WHERE files.project_id = project.id
        AND project.owner_id <> ${params.authorId}
        AND ${
          author.serviceAccountId
            ? sql`files.service_account_id = ${author.serviceAccountId}::uuid`
            : sql`files.user_id = ${author.userId}`
        }
    `);
  }

  /** Files belonging to one project (newest first), any author; org-scoped. */
  static async listByProject(
    params: {
      organizationId: string;
      projectId: string;
    },
    executor: typeof db | Transaction = db,
  ): Promise<SandboxArtifactRow[]> {
    return executor
      .select(artifactColumns)
      .from(schema.filesTable)
      .where(
        and(
          eq(schema.filesTable.organizationId, params.organizationId),
          eq(schema.filesTable.projectId, params.projectId),
        ),
      )
      .orderBy(desc(schema.filesTable.createdAt));
  }

  /**
   * One viewer's files inside one MCP App (newest first), metadata only. This
   * is the app runtime's whole file namespace: another viewer of the same app,
   * and the same viewer's chats and projects, are all separate scopes.
   */
  static async listByAppAndUser(params: {
    organizationId: string;
    userId: string;
    appId: string;
  }): Promise<SandboxArtifactRow[]> {
    return db
      .select(artifactColumns)
      .from(schema.filesTable)
      .where(
        and(
          eq(schema.filesTable.organizationId, params.organizationId),
          eq(schema.filesTable.appId, params.appId),
          ownedBy(schema.filesTable, params.userId),
        ),
      )
      .orderBy(desc(schema.filesTable.createdAt));
  }

  /**
   * The user's no-project files in one conversation (newest first), metadata
   * only. This is the personal "My Files" scope after no-project files became
   * conversation-scoped: a chat sees only its own files, never another
   * conversation's. Project files are excluded (they use {@link listByProject}).
   */
  static async listNoProjectByConversation(params: {
    organizationId: string;
    userId: string;
    conversationId: string;
  }): Promise<SandboxArtifactRow[]> {
    return db
      .select(artifactColumns)
      .from(schema.filesTable)
      .where(
        and(
          eq(schema.filesTable.organizationId, params.organizationId),
          eq(schema.filesTable.conversationId, params.conversationId),
          ownedBy(schema.filesTable, params.userId),
          isNull(schema.filesTable.projectId),
        ),
      )
      .orderBy(desc(schema.filesTable.createdAt));
  }

  /**
   * Every no-project file produced in one conversation (any author), with the
   * storage pointer needed to purge external bytes. Used to clean up a
   * conversation's files when it is deleted — project files (which outlive the
   * conversation) are excluded.
   */
  static async listNoProjectFilesForConversation(
    params: {
      organizationId: string;
      conversationId: string;
    },
    executor: typeof db | Transaction = db,
  ): Promise<SandboxArtifactRow[]> {
    return executor
      .select(artifactColumns)
      .from(schema.filesTable)
      .where(
        and(
          eq(schema.filesTable.organizationId, params.organizationId),
          eq(schema.filesTable.conversationId, params.conversationId),
          isNull(schema.filesTable.projectId),
        ),
      );
  }

  /** Files the user authored in one conversation, newest first. */
  static async listByConversation(params: {
    organizationId: string;
    userId: string;
    conversationId: string;
  }): Promise<SandboxArtifactRow[]> {
    return db
      .select(artifactColumns)
      .from(schema.filesTable)
      .where(
        and(
          eq(schema.filesTable.organizationId, params.organizationId),
          eq(schema.filesTable.conversationId, params.conversationId),
          ownedBy(schema.filesTable, params.userId),
        ),
      )
      .orderBy(desc(schema.filesTable.createdAt));
  }

  /** File metadata (no bytes) produced in a conversation, any author, oldest first. */
  static async listMetadataByConversationId(params: {
    conversationId: string;
    organizationId: string;
  }): Promise<PersistedFileMeta[]> {
    return db
      .select({
        id: schema.filesTable.id,
        filename: schema.filesTable.filename,
        mimeType: schema.filesTable.mimeType,
        sizeBytes: schema.filesTable.sizeBytes,
        createdAt: schema.filesTable.createdAt,
        projectId: schema.filesTable.projectId,
      })
      .from(schema.filesTable)
      .where(
        and(
          eq(schema.filesTable.conversationId, params.conversationId),
          eq(schema.filesTable.organizationId, params.organizationId),
        ),
      )
      .orderBy(asc(schema.filesTable.createdAt), asc(schema.filesTable.id));
  }

  /**
   * Delete an organization's files held in a blob provider. Returns where
   * their bytes are, for the caller to remove.
   */
  static async deleteHeldByBlobProviders(
    organizationId: string,
    tx: Transaction,
  ) {
    return tx
      .delete(schema.filesTable)
      .where(
        and(
          eq(schema.filesTable.organizationId, organizationId),
          isNotNull(schema.filesTable.blobProviderId),
        ),
      )
      .returning({
        organizationId: schema.filesTable.organizationId,
        storageProvider: schema.filesTable.storageProvider,
        objectKey: schema.filesTable.objectKey,
        blobProviderId: schema.filesTable.blobProviderId,
      });
  }

  static async deleteById(
    id: string,
    executor: typeof db | Transaction = db,
  ): Promise<void> {
    await executor
      .delete(schema.filesTable)
      .where(eq(schema.filesTable.id, id));
  }

  /**
   * How many of an organization's stored files each blob provider holds:
   * uploaded files, knowledge base files and room files alike.
   */
  static async countByBlobProvider(
    organizationId: string,
  ): Promise<Map<string, number>> {
    const { filesTable, kbFilesTable, roomFilesTable, roomsTable } = schema;
    const [files, kbFiles, roomFiles] = await Promise.all([
      db
        .select({ blobProviderId: filesTable.blobProviderId, files: count() })
        .from(filesTable)
        .where(
          and(
            eq(filesTable.organizationId, organizationId),
            isNotNull(filesTable.blobProviderId),
          ),
        )
        .groupBy(filesTable.blobProviderId),
      db
        .select({ blobProviderId: kbFilesTable.blobProviderId, files: count() })
        .from(kbFilesTable)
        .where(
          and(
            eq(kbFilesTable.organizationId, organizationId),
            isNotNull(kbFilesTable.blobProviderId),
          ),
        )
        .groupBy(kbFilesTable.blobProviderId),
      db
        .select({
          blobProviderId: roomFilesTable.blobProviderId,
          files: count(),
        })
        .from(roomFilesTable)
        .innerJoin(roomsTable, eq(roomsTable.id, roomFilesTable.roomId))
        .where(
          and(
            eq(roomsTable.organizationId, organizationId),
            isNotNull(roomFilesTable.blobProviderId),
          ),
        )
        .groupBy(roomFilesTable.blobProviderId),
    ]);
    const counts = new Map<string, number>();
    for (const row of [...files, ...kbFiles, ...roomFiles]) {
      if (!row.blobProviderId) continue;
      counts.set(
        row.blobProviderId,
        (counts.get(row.blobProviderId) ?? 0) + row.files,
      );
    }
    return counts;
  }

  /**
   * Point an organization's `filesystem` or `s3` rows that name no blob
   * provider yet at the one created from the deprecated
   * ARCHESTRA_FILE_STORAGE_* variables. The rows keep their provider value and
   * key, so a pod of the previous release still reads them during a rolling
   * upgrade. Returns how many rows it changed.
   */
  static async assignBlobProviderToEnvRows(params: {
    organizationId: string;
    storageProvider: "filesystem" | "s3";
    blobProviderId: string;
  }): Promise<number> {
    const rows = await db
      .update(schema.filesTable)
      .set({ blobProviderId: params.blobProviderId })
      .where(
        and(
          eq(schema.filesTable.organizationId, params.organizationId),
          eq(schema.filesTable.storageProvider, params.storageProvider),
          isNull(schema.filesTable.blobProviderId),
        ),
      )
      .returning({ id: schema.filesTable.id });
    return rows.length;
  }
}

export default FileModel;

/** A file with this name already exists in the owner scope (user or project). */
export class FileNameExistsError extends Error {
  constructor(filename: string) {
    super(`a file named "${filename}" already exists`);
    this.name = "FileNameExistsError";
  }
}

// === internal ===

type FileRow = typeof schema.filesTable.$inferSelect;

function toPersistedFile(row: FileRow): PersistedFile {
  const { serviceAccountId: _serviceAccountId, ...rest } = row;
  return normalizeByteaField(
    { ...rest, userId: userIdFromOwnerColumns(row) },
    "data",
  );
}

/** Postgres unique_violation, as surfaced by the pg and PGlite drivers. */
function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { code?: string }).code;
  const cause = (error as { cause?: { code?: string } }).cause;
  return code === "23505" || cause?.code === "23505";
}
