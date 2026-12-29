import {
  EDITABLE_TEXT_FILE_MAX_BYTES,
  isEditableTextFile,
  PROJECT_INSTRUCTIONS_FILENAME,
} from "@archestra/shared";
import { serviceAccountIdFromUserId } from "@/auth/service-account-user-id";
import type { Transaction } from "@/database";
import logger from "@/logging";
import {
  FileModel,
  FileNameExistsError,
  ProjectAccessModel,
  ProjectModel,
  UserModel,
} from "@/models";
import { metrics } from "@/observability";
import type {
  PersistedFile,
  SandboxArtifactRow,
  SandboxFileListItem,
} from "@/types";
import type { BlobProviderObjectStore } from "./blob-provider-object-store";
import { UnsafePathError } from "./file-path";
import {
  activeFileStore,
  blobProviderIdOf,
  deleteRowBytes,
  type ExternalBytes,
  prepareBytesRemoval,
  readRowBytes,
} from "./file-storage";
import { mimeFromExtension, resolveArtifactMime } from "./mime-sniff";
import {
  FileBytesMissingError,
  FilePathConflictError,
  type OwnerScope,
} from "./object-store";
import { SkillSandboxError } from "./types";

/** MIME type the project instructions file is stored as. */
const INSTRUCTIONS_MIME_TYPE = "text/markdown";

/**
 * A delete targeted the project's instructions file (`instructions.md`). The
 * instructions file is an ordinary, available project file in every other
 * respect, but it cannot be deleted through the generic file surface — the way
 * to remove its guidance is to save empty content. Extends
 * {@link SkillSandboxError} so the sandbox tool handlers surface it as a clean,
 * model-facing message.
 */
export class FileNotDeletableError extends SkillSandboxError {
  constructor(filename: string) {
    super(
      `"${filename}" is the project's instructions file and can't be deleted. ` +
        `Clear its contents from the project's Instructions panel instead.`,
    );
    this.name = "FileNotDeletableError";
  }
}

/** Which files a `search` lists — a single owner scope. */
type FileSearchScope =
  | { kind: "conversation"; conversationId: string }
  | { kind: "project"; projectId: string; projectName: string | null }
  | { kind: "app"; appId: string };

/**
 * The scope a `my_file` resolution (by id or filename) is confined to: the
 * current conversation for a no-project chat, the project for a project chat,
 * or the app for an MCP App runtime (whose namespace is the (app, viewer) pair
 * and never a chat's or project's files).
 */
type MyFileScope =
  | { kind: "conversation"; conversationId: string }
  | { kind: "project"; projectId: string }
  | { kind: "app"; appId: string };

/** The owner half of an untracked-object ref (ids only; ACL is checked from it). */
type RefScope =
  | { kind: "user"; userId: string }
  | { kind: "project"; projectId: string };

/** A file resolved for read: bytes + display metadata. `id` is null for untracked. */
type ResolvedFile = {
  id: string | null;
  filename: string;
  mimeType: string;
  data: Buffer;
};

type ResolvedMyFile = {
  /** The backing row id, for recording a conversation file touch; null for an
   * untracked (hand-placed) object that has no `files` row. */
  fileId: string | null;
  data: Buffer;
  mimeType: string;
  originalName: string;
};
/** What edit/overwrite/delete act on: a `files` row, or a project's hand-placed object. */
export type MyFileTarget =
  | { kind: "row"; file: PersistedFile }
  | {
      kind: "object";
      ref: string;
      filename: string;
      mimeType: string;
      projectId: string;
    };
export type MyFileResolutionError = {
  error: "not_found" | "ambiguous" | "missing_bytes" | "outside_project";
};

/**
 * The single entry point for persistent "My Files" access: `put`/`get`/`delete`
 * for bytes, `search` for an owner scope (personal or project), and `list` for a
 * conversation. When an external object store is configured, `search`/`get`/
 * `delete` also cover objects placed in it by hand (no DB row), addressed by an
 * `obj_` ref whose access is derived from its scope. Rows go through `FileModel`;
 * bytes through the provider-agnostic object-store seam. Consumers call this —
 * never `FileModel` or a store directly.
 */
class FileStore {
  /**
   * Persist bytes then insert the row, rolling the bytes back if the insert
   * fails. A duplicate name in scope — from the partial unique index or the
   * store's exclusive write — surfaces as {@link FileNameExistsError}.
   */
  async put(params: {
    organizationId: string;
    userId: string;
    projectId: string | null;
    conversationId: string | null;
    appId?: string | null;
    sandboxId?: string | null;
    filename: string;
    mimeType: string;
    sizeBytes: number;
    data: Buffer;
  }): Promise<PersistedFile> {
    const active = await activeFileStore(params.organizationId);
    let bytes: ExternalBytes = {
      organizationId: params.organizationId,
      storageProvider: "db",
      objectKey: null,
      blobProviderId: null,
    };
    let dbData: Buffer | null = params.data;
    if (active) {
      const scope = await this.resolveScope(params);
      try {
        const { key } = await active.store.write({
          scope,
          name: params.filename,
          data: params.data,
        });
        bytes = {
          organizationId: params.organizationId,
          storageProvider: "blob_provider",
          objectKey: key,
          blobProviderId: active.blobProviderId,
        };
        dbData = null;
      } catch (error) {
        if (error instanceof FilePathConflictError) {
          throw new FileNameExistsError(params.filename);
        }
        throw error;
      }
    }
    try {
      return await FileModel.insertRow({
        organizationId: params.organizationId,
        userId: params.userId,
        projectId: params.projectId,
        conversationId: params.conversationId,
        appId: params.appId ?? null,
        sandboxId: params.sandboxId ?? null,
        filename: params.filename,
        mimeType: params.mimeType,
        sizeBytes: params.sizeBytes,
        storageProvider: bytes.storageProvider ?? "db",
        data: dbData,
        objectKey: bytes.objectKey ?? null,
        blobProviderId: bytes.blobProviderId ?? null,
      });
    } catch (error) {
      await deleteRowBytes(bytes).catch(() => {});
      throw error;
    }
  }

  /**
   * Fetch a file the caller may access plus its bytes. `ref` is a UUID (a row) or
   * an `obj_` ref (an untracked object, access derived from its scope). Returns
   * null for "not found" AND "not yours" alike; throws
   * {@link FileBytesMissingError} when the bytes are gone.
   */
  async get(params: {
    ref: string;
    organizationId: string;
    userId: string;
  }): Promise<ResolvedFile | null> {
    const parsed = parseObjectRef(params.ref);
    if (parsed) {
      const active = await activeFileStore(params.organizationId);
      if (!active) return null;
      if (!(await this.canAccessScope(parsed.scope, params))) return null;
      return this.readObjectResolved(parsed, active.store);
    }
    const file = await this.authorizedFile(params);
    return file ? this.rowToResolved(file) : null;
  }

  /**
   * Read-only bytes for a `project:admin` overseeing a foreign project: resolves
   * only PROJECT-scoped files/objects (never personal ones) in the org, WITHOUT
   * the owner/share check. The caller (artifact route) must have already
   * confirmed `project:admin`. Distinct from {@link get}/{@link delete} so the
   * admin allowance can never reach a write/delete path.
   */
  async getProjectScopedForAdmin(params: {
    ref: string;
    organizationId: string;
  }): Promise<ResolvedFile | null> {
    const parsed = parseObjectRef(params.ref);
    if (parsed) {
      if (parsed.scope.kind !== "project") return null;
      const active = await activeFileStore(params.organizationId);
      if (!active) return null;
      if (!(await this.projectInOrg(parsed.scope.projectId, params))) {
        return null;
      }
      return this.readObjectResolved(parsed, active.store);
    }
    if (!UUID_RE.test(params.ref)) return null;
    const file = await FileModel.findById(params.ref);
    if (!file || file.organizationId !== params.organizationId) return null;
    if (!file.projectId) return null; // never expose personal files
    if (!(await this.projectInOrg(file.projectId, params))) return null;
    return this.rowToResolved(file);
  }

  /**
   * Bytes of a file an A2A task delivered, without the owner/share check. The
   * caller MUST already have authorized the read through the task (it may read
   * the task, and the task produced this file); the org check here only keeps a
   * row from another organization out.
   */
  async getDeliveredByA2ATask(params: {
    fileId: string;
    organizationId: string;
  }): Promise<ResolvedFile | null> {
    if (!UUID_RE.test(params.fileId)) return null;
    const file = await FileModel.findById(params.fileId);
    if (!file || file.organizationId !== params.organizationId) return null;
    return this.rowToResolved(file);
  }

  /**
   * Delete a PROJECT-scoped file/object for a confirmed `project:admin`, without
   * the owner/share check — oversight delete of a foreign project's files. Never
   * touches personal (no-project) files. The route MUST verify `project:admin`
   * before calling this; `delete` stays the share/owner path for everyone else.
   */
  async deleteProjectScopedForAdmin(params: {
    ref: string;
    organizationId: string;
  }): Promise<boolean> {
    const parsed = parseObjectRef(params.ref);
    if (parsed) {
      if (parsed.scope.kind !== "project") return false;
      const store = (await activeFileStore(params.organizationId))?.store;
      if (!store) return false;
      if (!(await this.projectInOrg(parsed.scope.projectId, params))) {
        return false;
      }
      // The instructions file is never deletable — not even via admin oversight.
      if (keyName(parsed.key) === PROJECT_INSTRUCTIONS_FILENAME) {
        throw new FileNotDeletableError(PROJECT_INSTRUCTIONS_FILENAME);
      }
      // Bind key→scope so a crafted ref can't delete a sibling folder's object.
      if (!(await this.objectRefOwned(parsed, store))) return false;
      await store.remove(parsed.key).catch(() => {});
      return true;
    }
    if (!UUID_RE.test(params.ref)) return false;
    const file = await FileModel.findById(params.ref);
    if (!file || file.organizationId !== params.organizationId) return false;
    if (!file.projectId) return false; // never delete personal files
    if (!(await this.projectInOrg(file.projectId, params))) return false;
    // The instructions file is never deletable — not even via admin oversight.
    if (file.filename === PROJECT_INSTRUCTIONS_FILENAME) {
      throw new FileNotDeletableError(file.filename);
    }
    await FileModel.deleteById(file.id);
    await deleteRowBytes(file).catch(() => {});
    return true;
  }

  /** Delete a file (row first, then its bytes) the caller may access. */
  async delete(params: {
    ref: string;
    organizationId: string;
    userId: string;
  }): Promise<boolean> {
    const parsed = parseObjectRef(params.ref);
    if (parsed) {
      const store = (await activeFileStore(params.organizationId))?.store;
      if (!store) return false;
      if (!(await this.canAccessScope(parsed.scope, params))) return false;
      // The instructions file is never deletable — including via an object ref
      // that addresses its bytes directly. Without this, deleting through the
      // object path would orphan the row (bytes gone, row left unreadable),
      // bypassing the row-level guard below.
      if (
        parsed.scope.kind === "project" &&
        keyName(parsed.key) === PROJECT_INSTRUCTIONS_FILENAME
      ) {
        throw new FileNotDeletableError(PROJECT_INSTRUCTIONS_FILENAME);
      }
      // Same key→scope binding as `get`: a crafted ref carrying the caller's own
      // scope but a sibling folder's key must NOT delete another scope's object.
      if (!(await this.objectRefOwned(parsed, store))) return false;
      await store.remove(parsed.key).catch(() => {});
      return true;
    }
    const file = await this.authorizedFile(params);
    if (!file) return false;
    // The project instructions file is available like any other file, but it is
    // never deletable — emptying it is the way to remove its guidance.
    if (file.projectId && file.filename === PROJECT_INSTRUCTIONS_FILENAME) {
      throw new FileNotDeletableError(file.filename);
    }
    await FileModel.deleteById(file.id);
    await deleteRowBytes(file).catch(() => {});
    return true;
  }

  /**
   * Delete a conversation's no-project files — both rows and external bytes —
   * when the conversation is deleted. No-project files belong to their
   * conversation, so they must not outlive it as unreachable orphans (the
   * `conversation_id` FK is `SET NULL`, so there is no row cascade; project
   * files, which outlive the conversation, are excluded). Must run BEFORE the
   * conversation row is deleted, while the files still carry its id. Best-effort
   * per file's bytes. Inline (`db`) rows just drop with the row.
   */
  async purgeConversationFiles(params: {
    organizationId: string;
    conversationId: string;
  }): Promise<void> {
    const purgeBytes = await this.purgeConversationFileRows(params);
    await purgeBytes();
  }

  /**
   * Row-deletion half of {@link purgeConversationFiles}, composable with a
   * caller-owned transaction (the retention sweep deletes file rows and the
   * conversation under one row lock). Returns a closure that best-effort
   * deletes the external bytes — with a transaction, call it AFTER commit so
   * bytes never vanish for rows a rollback resurrects.
   */
  async purgeConversationFileRows(
    params: {
      organizationId: string;
      conversationId: string;
    },
    executor?: Transaction,
  ): Promise<() => Promise<void>> {
    const rows = await FileModel.listNoProjectFilesForConversation(
      params,
      executor,
    );
    for (const row of rows) {
      await FileModel.deleteById(row.id, executor);
    }
    return async () => {
      await Promise.all(
        rows.map((row) =>
          deleteRowBytes({
            ...row,
            organizationId: params.organizationId,
          }).catch(() => {}),
        ),
      );
    };
  }

  /**
   * Capture the external bytes of a permanently deleted project's files, so the
   * caller can remove them once the row cascade has taken the rows naming them.
   * Unlike {@link purgeConversationFileRows} this deletes no rows: the project
   * cascade already removes `files`. Inline (`db`) bytes die with the row and
   * the returned closure is a no-op for them.
   *
   * ROWS ONLY — the project's folder in the object store is never listed. A
   * file's owner is the `project_id` on its row; the folder is named by SLUG
   * (`scopeFolder`), which is unique only per-organization and is freed for
   * reuse by this very purge, so it cannot attribute anything to anyone.
   * Objects sitting in the folder with no row are therefore left behind,
   * exactly as the pre-soft-delete hard delete left them.
   *
   * Capture and closure BOTH run inside the caller's transaction — see
   * `ProjectService.purge` for the ordering, and for why this differs from the
   * conversation equivalent, which defers its closure to after commit.
   *
   * Best-effort per object: one that refuses to go must not strand the rest,
   * and the row naming it is gone either way, so there is nothing left to retry
   * against. The closure returns how many objects were left behind, so the
   * caller can say so; each one is also logged WITH ITS OBJECT KEY and counted
   * on `file_storage_orphaned_objects_total`. The key is the point — the `files`
   * row naming it dies in this same transaction, so once this returns, that log
   * line is the only thing in the system that still knows the object exists.
   */
  async captureProjectFileBytes(
    params: {
      organizationId: string;
      projectId: string;
    },
    // Required, not optional: the capture has to see the rows before the
    // cascade removes them, which only the caller's transaction guarantees.
    executor: Transaction,
  ): Promise<() => Promise<number>> {
    const rows = await FileModel.listByProject(params, executor);
    const blobs: ExternalBytes[] = rows.map((row) => ({
      organizationId: params.organizationId,
      storageProvider: row.storageProvider,
      objectKey: row.objectKey,
      blobProviderId: row.blobProviderId,
    }));
    // The stores are found now, through the caller's transaction: the closure
    // runs while it is still open and must not wait on a second connection.
    const removeBytes = await prepareBytesRemoval(blobs, executor);

    return async () => {
      let orphaned = 0;
      // Chunked rather than one `Promise.all` over the whole set: a project
      // with thousands of files would otherwise open thousands of concurrent
      // requests to the object store at once.
      for (let i = 0; i < blobs.length; i += PROJECT_BYTE_PURGE_CHUNK) {
        await Promise.all(
          blobs.slice(i, i + PROJECT_BYTE_PURGE_CHUNK).map((blob) =>
            // The failure path reports exactly which object stayed behind,
            // not merely that one did.
            removeBytes(blob).catch((err) => {
              orphaned += 1;
              logOrphan(err, params, blob);
            }),
          ),
        );
      }
      return orphaned;
    };
  }

  /**
   * List one owner scope (a no-project conversation or a project), optionally
   * filtered by name. For a project scope with an object store configured, DB
   * rows are merged with objects present in the store but not in the table
   * (placed by hand), deduped by key; no-project scopes have no such objects.
   */
  async search(params: {
    organizationId: string;
    userId: string;
    scope: FileSearchScope;
    query?: string;
  }): Promise<SandboxFileListItem[]> {
    const { scope } = params;
    const rows = await this.listRowsInScope({
      organizationId: params.organizationId,
      userId: params.userId,
      scope,
    });
    const projectName = scope.kind === "project" ? scope.projectName : null;
    const projectId = scope.kind === "project" ? scope.projectId : null;
    const query = params.query?.toLowerCase() ?? null;
    const items = rows
      .filter((r) => !query || r.filename.toLowerCase().includes(query))
      .map((r) => toListItem(r, projectName));

    // Hand-placed (rowless) objects are only surfaced for project scopes; the
    // personal/no-project untracked path was dropped when no-project files
    // became conversation-scoped (it would otherwise span conversations).
    const active =
      scope.kind === "project"
        ? await activeFileStore(params.organizationId)
        : null;
    if (active && scope.kind === "project") {
      const ownerScope = await this.projectScope(scope.projectId);
      if (ownerScope) {
        const refScope: RefScope = {
          kind: "project",
          projectId: scope.projectId,
        };
        // Only rows in the listed provider name one of its objects; the same
        // key in another provider is a different file.
        const known = new Set<string>();
        for (const r of rows) {
          if (r.objectKey && r.blobProviderId === active.blobProviderId) {
            known.add(r.objectKey);
          }
        }
        for (const obj of await active.store.enumerate(ownerScope)) {
          if (known.has(obj.key)) continue;
          if (query && !obj.name.toLowerCase().includes(query)) continue;
          items.push({
            id: null,
            downloadRef: encodeObjectRef(refScope, obj.key),
            filename: obj.name,
            mimeType: mimeFromExtension(obj.name),
            sizeBytes: obj.size,
            createdAt: obj.modifiedAt,
            downloadable: true,
            projectId,
            projectName,
          });
        }
      }
    }
    return items;
  }

  /**
   * List the files of one conversation. `authorUserId` set → only that author's
   * files (newest first); omitted → every author's files (oldest first, the chat
   * Files panel's "generated" section). DB-only: a conversation is a row concept.
   */
  async list(params: {
    organizationId: string;
    conversationId: string;
    authorUserId?: string;
  }): Promise<SandboxFileListItem[]> {
    if (params.authorUserId) {
      const rows = await FileModel.listByConversation({
        organizationId: params.organizationId,
        userId: params.authorUserId,
        conversationId: params.conversationId,
      });
      return rows.map((r) => toListItem(r, null));
    }
    const meta = await FileModel.listMetadataByConversationId({
      conversationId: params.conversationId,
      organizationId: params.organizationId,
    });
    return meta.map((m) => ({
      id: m.id,
      downloadRef: m.id,
      filename: m.filename,
      mimeType: m.mimeType,
      sizeBytes: m.sizeBytes,
      createdAt: m.createdAt,
      downloadable: true,
      projectId: null,
      projectName: null,
    }));
  }

  /**
   * Resolve a `my_file` upload source (by row id, or by `filename` within the
   * chat's scope — the current conversation for a no-project chat, the project
   * for a project chat) to its bytes. A duplicated filename is reported as
   * ambiguous rather than picking one silently. For a project scope a
   * hand-placed object (no row) is matched by ref/filename too; no-project
   * (conversation) scopes have no hand-placed objects.
   */
  async resolveMyFileSource(params: {
    organizationId: string;
    userId: string;
    id?: string;
    filename?: string;
    scope: MyFileScope;
  }): Promise<ResolvedMyFile | MyFileResolutionError> {
    // A stable `obj_` ref (from search_files) addresses a hand-placed object
    // directly — only project scopes surface those.
    if (params.id && parseObjectRef(params.id)) {
      if (params.scope.kind !== "project") return { error: "not_found" };
      return this.resolveUntrackedByRef({
        organizationId: params.organizationId,
        projectId: params.scope.projectId,
        ref: params.id,
      });
    }
    const row = await this.findMyFileRow(params);
    if (row === null) {
      // no matching row — for a project, try a hand-placed object by filename.
      if (params.scope.kind !== "project") return { error: "not_found" };
      return this.resolveUntrackedByName({
        organizationId: params.organizationId,
        projectId: params.scope.projectId,
        filename: params.filename ?? "",
      });
    }
    if ("error" in row) return row;
    return this.readBytes(row);
  }

  /**
   * Resolve a `my_file` ref (id, or filename within scope) to its row, for
   * edit/delete. Same resolution + ACL as {@link resolveMyFileSource}, but
   * returns the row and never falls back to a rowless (hand-placed) object.
   */
  async resolveMyFileRef(params: {
    organizationId: string;
    userId: string;
    id?: string;
    filename?: string;
    scope: MyFileScope;
  }): Promise<PersistedFile | MyFileResolutionError> {
    const row = await this.findMyFileRow(params);
    if (row === null) return { error: "not_found" };
    return row;
  }

  /**
   * Resolve a `my_file` ref (id, filename, or `obj_` ref) to the file that
   * edit/overwrite/delete act on. Rows resolve exactly as
   * {@link resolveMyFileRef}; for a project scope a hand-placed object (no row)
   * is matched too, so whatever `search_files` lists can be changed. An object's
   * ref is re-minted from the scope's own project, never echoed from the caller,
   * so a ref naming another project resolves to not-found here.
   */
  async resolveMyFileTarget(params: {
    organizationId: string;
    userId: string;
    id?: string;
    filename?: string;
    scope: MyFileScope;
  }): Promise<MyFileTarget | MyFileResolutionError> {
    const parsed = params.id ? parseObjectRef(params.id) : null;
    if (params.id && parsed) {
      if (params.scope.kind !== "project") return { error: "not_found" };
      return (
        (await this.findUntrackedObject({
          organizationId: params.organizationId,
          projectId: params.scope.projectId,
          matches: (o) => o.key === parsed.key,
        })) ?? { error: "not_found" }
      );
    }
    const row = await this.findMyFileRow(params);
    if (row === null) {
      if (params.scope.kind !== "project") return { error: "not_found" };
      return (
        (await this.findUntrackedObject({
          organizationId: params.organizationId,
          projectId: params.scope.projectId,
          matches: (o) => o.name === params.filename,
        })) ?? { error: "not_found" }
      );
    }
    if ("error" in row) return row;
    return { kind: "row", file: row };
  }

  /**
   * Replace a resolved file's bytes in place (edit_file, and the overwrite
   * paths of save_file / download_file / copy_file). A row keeps its id; a
   * project's hand-placed object stays rowless at the same key, so its `obj_`
   * ref is the id reported back. Returns null when the file can no longer be
   * reached.
   */
  async replace(params: {
    target: MyFileTarget;
    mimeType: string;
    data: Buffer;
    organizationId: string;
    userId: string;
  }): Promise<{ fileId: string; mimeType: string; sizeBytes: number } | null> {
    const { target, data } = params;
    if (target.kind === "row") {
      const updated = await this.update({
        file: target.file,
        mimeType: params.mimeType,
        sizeBytes: data.byteLength,
        data,
      });
      return updated
        ? {
            fileId: updated.id,
            mimeType: updated.mimeType,
            sizeBytes: updated.sizeBytes,
          }
        : null;
    }
    const written = await this.updateObject({
      ref: target.ref,
      organizationId: params.organizationId,
      userId: params.userId,
      data,
    });
    // a rowless object has no stored mime; it is always derived from its name.
    return written
      ? {
          fileId: target.ref,
          mimeType: target.mimeType,
          sizeBytes: data.byteLength,
        }
      : null;
  }

  /**
   * Resolve a headless (no-project, no-conversation) file by name, for a
   * headless `save_file` overwrite — there is no conversation/project scope to
   * resolve within, so this targets the orphan bucket directly.
   */
  async resolveOrphanRef(params: {
    organizationId: string;
    userId: string;
    filename: string;
  }): Promise<PersistedFile | MyFileResolutionError> {
    const row = await FileModel.findOrphanByName(params);
    return row ?? { error: "not_found" };
  }

  /**
   * Replace a file's bytes in place (edit_file), keeping its id and filename.
   * Re-stores via the active backend and updates the row; drops the old external
   * bytes if they lived at a different key. Returns null if the row vanished.
   */
  async update(params: {
    file: PersistedFile;
    mimeType: string;
    sizeBytes: number;
    data: Buffer;
  }): Promise<PersistedFile | null> {
    const { file } = params;
    const active = await activeFileStore(file.organizationId);
    if (active) {
      const scope = await this.resolveScope({
        userId: file.userId,
        projectId: file.projectId,
        conversationId: file.conversationId,
        appId: file.appId,
      });
      const { key } = await active.store.write({
        scope,
        name: file.filename,
        data: params.data,
        overwrite: true,
      });
      const updated = await FileModel.updateContent({
        id: file.id,
        organizationId: file.organizationId,
        storageProvider: "blob_provider",
        objectKey: key,
        blobProviderId: active.blobProviderId,
        data: null,
        mimeType: params.mimeType,
        sizeBytes: params.sizeBytes,
      });
      if (!updated) return null;
      // Drop the old external bytes unless the new ones replaced them in
      // place: same key in the same provider.
      if (
        file.objectKey !== key ||
        (await blobProviderIdOf(file)) !== active.blobProviderId
      ) {
        await deleteRowBytes(file).catch(() => {});
      }
      return updated;
    }
    // inline db: bytes live in the row. Bytes the file had in a blob provider
    // are removed once the row no longer names them.
    const updated = await FileModel.updateContent({
      id: file.id,
      organizationId: file.organizationId,
      storageProvider: "db",
      objectKey: null,
      blobProviderId: null,
      data: params.data,
      mimeType: params.mimeType,
      sizeBytes: params.sizeBytes,
    });
    if (updated) await deleteRowBytes(file).catch(() => {});
    return updated;
  }

  /**
   * Overwrite a text file's content from the browser editor: a row, or a
   * project's hand-placed object (`obj_` ref, no row) — the Files panel lists
   * both. Authorizes with the same author-or-project-access rule as {@link get}
   * and {@link delete}, then replaces the bytes in place (a row through
   * {@link update}, keeping its stored MIME; an object at its same key, so it
   * stays rowless). Restricted to Markdown/plain-text files; the project
   * instructions file keeps its own owner/admin-only route and is refused here so
   * the generic project-access rule can't rewrite project guidance.
   *
   * Oversight `project:admin` never reaches a write here: this uses
   * `authorizedFile` / `updateObject`, not the `getProjectScopedForAdmin`
   * fallback, so an overseeing admin who is not the author / not a project
   * member gets `not_found`.
   */
  async updateTextFileContent(params: {
    ref: string;
    organizationId: string;
    userId: string;
    content: string;
  }): Promise<
    | { id: string; filename: string; mimeType: string; sizeBytes: number }
    | { error: "not_found" | "reserved" | "not_editable" | "too_large" }
  > {
    const data = Buffer.from(params.content, "utf8");
    const parsed = parseObjectRef(params.ref);
    if (parsed) {
      if (parsed.scope.kind !== "project") return { error: "not_found" };
      const filename = keyName(parsed.key);
      const mimeType = mimeFromExtension(filename);
      const refused = refuseTextEdit({
        projectScoped: true,
        filename,
        mimeType,
        data,
      });
      if (refused) return refused;
      const written = await this.updateObject({ ...params, data });
      if (!written) return { error: "not_found" };
      return { id: params.ref, filename, mimeType, sizeBytes: data.byteLength };
    }
    const file = await this.authorizedFile(params);
    if (!file) return { error: "not_found" };
    const refused = refuseTextEdit({
      projectScoped: file.projectId !== null,
      filename: file.filename,
      mimeType: file.mimeType,
      data,
    });
    if (refused) return refused;
    // Preserve the stored MIME — a content edit of a text file never changes its
    // type (mirrors the edit_file tool).
    const updated = await this.update({
      file,
      mimeType: file.mimeType,
      sizeBytes: data.byteLength,
      data,
    });
    return updated ?? { error: "not_found" };
  }

  /**
   * Read a project's instructions file content, or null when it has never been
   * saved. Resolves the backing row by name only — a same-named hand-placed
   * object never stands in for the (possibly empty) real file, so "no row" is the
   * single source of the virtual/empty state.
   */
  async readProjectInstructions(params: {
    organizationId: string;
    projectId: string;
  }): Promise<string | null> {
    const row = await FileModel.findByProjectAndName({
      organizationId: params.organizationId,
      projectId: params.projectId,
      filename: PROJECT_INSTRUCTIONS_FILENAME,
    });
    if (!row) return null;
    return (await readRowBytes(row)).toString("utf8");
  }

  /**
   * Create or replace a project's instructions file with `content` (empty is a
   * valid, kept file). Upserts the reserved name through the normal write path.
   */
  async writeProjectInstructions(params: {
    organizationId: string;
    userId: string;
    projectId: string;
    content: string;
  }): Promise<void> {
    const data = Buffer.from(params.content, "utf8");
    const existing = await FileModel.findByProjectAndName({
      organizationId: params.organizationId,
      projectId: params.projectId,
      filename: PROJECT_INSTRUCTIONS_FILENAME,
    });
    if (existing) {
      await this.update({
        file: existing,
        mimeType: INSTRUCTIONS_MIME_TYPE,
        sizeBytes: data.byteLength,
        data,
      });
      return;
    }
    await this.put({
      organizationId: params.organizationId,
      userId: params.userId,
      projectId: params.projectId,
      conversationId: null,
      sandboxId: null,
      filename: PROJECT_INSTRUCTIONS_FILENAME,
      mimeType: INSTRUCTIONS_MIME_TYPE,
      sizeBytes: data.byteLength,
      data,
    });
  }

  // === internal ===

  /**
   * Resolve a `my_file` ref to its row: by id (org + scope checked), or by exact
   * filename within the scope. Returns the row, a definitive error (ambiguous /
   * outside_project / not_found-by-id), or null when no row matches a filename
   * (the caller may then try a hand-placed object).
   */
  private async findMyFileRow(params: {
    organizationId: string;
    userId: string;
    id?: string;
    filename?: string;
    scope: MyFileScope;
  }): Promise<PersistedFile | MyFileResolutionError | null> {
    const { scope } = params;
    if (params.id) {
      // a non-UUID id is never a row id (and would error the uuid column query).
      if (!UUID_RE.test(params.id)) return { error: "not_found" };
      const file = await FileModel.findById(params.id);
      if (!file || file.organizationId !== params.organizationId) {
        return { error: "not_found" };
      }
      if (scope.kind === "project") {
        if (file.projectId !== scope.projectId)
          return { error: "outside_project" };
      } else if (scope.kind === "app") {
        // this app's own file, authored by this viewer — nothing else. Another
        // viewer's row in the same app is as invisible as a foreign app's.
        if (file.appId !== scope.appId || file.userId !== params.userId) {
          return { error: "not_found" };
        }
      } else if (
        file.projectId != null ||
        file.appId != null ||
        file.conversationId !== scope.conversationId ||
        file.userId !== params.userId
      ) {
        // a no-project file authored by this user in this conversation only.
        return { error: "not_found" };
      }
      return file;
    }
    const filename = params.filename ?? "";
    const candidates = await this.listRowsInScope({
      organizationId: params.organizationId,
      userId: params.userId,
      scope,
    });
    const matches = candidates.filter((f) => f.filename === filename);
    if (matches.length > 1) return { error: "ambiguous" };
    if (matches.length === 1) {
      const file = await FileModel.findById(matches[0].id);
      return file ?? { error: "not_found" };
    }
    return null;
  }

  /**
   * An untracked object addressed by its stable `obj_` ref, confined to the
   * caller's chat scope: the owner scope is derived from the chat (NOT the ref's
   * embedded scope), and the key must belong to it (verified by enumeration). So
   * a ref carrying a foreign or crafted key resolves to not-found, never a
   * cross-scope read.
   */
  private async resolveUntrackedByRef(params: {
    organizationId: string;
    projectId: string;
    ref: string;
  }): Promise<ResolvedMyFile | MyFileResolutionError> {
    const parsed = parseObjectRef(params.ref);
    if (!parsed) return { error: "not_found" };
    const store = (await activeFileStore(params.organizationId))?.store;
    if (!store) return { error: "not_found" };
    const ownerScope = await this.projectScope(params.projectId);
    if (!ownerScope) return { error: "not_found" };
    if (
      !(await store.enumerate(ownerScope)).some((o) => o.key === parsed.key)
    ) {
      return { error: "not_found" };
    }
    try {
      const data = await store.read(parsed.key);
      const name = keyName(parsed.key);
      return {
        fileId: null,
        data,
        mimeType: resolveArtifactMime({
          buffer: data,
          claimed: mimeFromExtension(name),
        }),
        originalName: name,
      };
    } catch (error) {
      if (error instanceof FileBytesMissingError)
        return { error: "missing_bytes" };
      if (error instanceof UnsafePathError) return { error: "not_found" };
      throw error;
    }
  }

  /**
   * Replace a hand-placed object's bytes in place (the rowless half of
   * {@link replace}). It stays rowless at the same key, so
   * its `obj_` ref is unchanged. Same authorization as {@link delete}: the
   * caller must reach the ref's scope, and the key must be an object that scope
   * owns. Returns false when it can't be reached.
   */
  private async updateObject(params: {
    ref: string;
    organizationId: string;
    userId: string;
    data: Buffer;
  }): Promise<boolean> {
    const parsed = parseObjectRef(params.ref);
    const store = (await activeFileStore(params.organizationId))?.store;
    if (!parsed || parsed.scope.kind !== "project" || !store) return false;
    if (!(await this.canAccessScope(parsed.scope, params))) return false;
    if (!(await this.objectRefOwned(parsed, store))) return false;
    const ownerScope = await this.projectScope(parsed.scope.projectId);
    if (!ownerScope) return false;
    const { key } = await store.write({
      scope: ownerScope,
      name: keyName(parsed.key),
      data: params.data,
      overwrite: true,
    });
    // enumerate only surfaces top-level objects, so (scope, name) is the key.
    return key === parsed.key;
  }

  /** A project's hand-placed object (no row), addressed by a fresh `obj_` ref. */
  private async findUntrackedObject(params: {
    organizationId: string;
    projectId: string;
    matches: (object: { key: string; name: string }) => boolean;
  }): Promise<Extract<MyFileTarget, { kind: "object" }> | null> {
    const store = (await activeFileStore(params.organizationId))?.store;
    if (!store) return null;
    const ownerScope = await this.projectScope(params.projectId);
    if (!ownerScope) return null;
    const objects = await store.enumerate(ownerScope);
    const match = objects.find(params.matches);
    if (!match) return null;
    return {
      kind: "object",
      ref: encodeObjectRef(
        { kind: "project", projectId: params.projectId },
        match.key,
      ),
      filename: match.name,
      mimeType: mimeFromExtension(match.name),
      projectId: params.projectId,
    };
  }

  /** An untracked object matched by filename within a project upload scope. */
  private async resolveUntrackedByName(params: {
    organizationId: string;
    projectId: string;
    filename: string;
  }): Promise<ResolvedMyFile | MyFileResolutionError> {
    const store = (await activeFileStore(params.organizationId))?.store;
    if (!store) return { error: "not_found" };
    const ownerScope = await this.projectScope(params.projectId);
    if (!ownerScope) return { error: "not_found" };
    const match = (await store.enumerate(ownerScope)).find(
      (o) => o.name === params.filename,
    );
    if (!match) return { error: "not_found" };
    try {
      const data = await store.read(match.key);
      return {
        fileId: null, // untracked object — no row to touch
        data,
        mimeType: resolveArtifactMime({
          buffer: data,
          claimed: mimeFromExtension(params.filename),
        }),
        originalName: params.filename,
      };
    } catch (error) {
      if (error instanceof FileBytesMissingError)
        return { error: "missing_bytes" };
      if (error instanceof UnsafePathError) return { error: "not_found" };
      throw error;
    }
  }

  /**
   * Bind an `obj_` ref's opaque key to the scope it claims: the key must be an
   * object that scope actually owns (verified by enumeration), so a ref carrying
   * the caller's own scope but a sibling folder's key (e.g. `other@x.com/secret`,
   * no traversal) resolves to "not owned" rather than reaching another tenant's
   * file under the shared root. Enumeration is provider-agnostic and skips
   * symlinks. Only project refs are minted today (personal untracked objects were
   * dropped with conversation scoping); the `user` scope arm is retained as
   * defense-in-depth for a hand-crafted ref and enumerates the flat `<email>`
   * folder.
   */
  private async objectRefOwned(
    parsed: { scope: RefScope; key: string },
    store: BlobProviderObjectStore,
  ): Promise<boolean> {
    const ownerScope =
      parsed.scope.kind === "user"
        ? await this.userScope(parsed.scope.userId)
        : await this.projectScope(parsed.scope.projectId);
    if (!ownerScope) return false;
    return (await store.enumerate(ownerScope)).some(
      (o) => o.key === parsed.key,
    );
  }

  /** Can the caller reach an untracked object's owner scope? */
  private async canAccessScope(
    scope: RefScope,
    caller: { organizationId: string; userId: string },
  ): Promise<boolean> {
    if (scope.kind === "user") return scope.userId === caller.userId;
    const project = await ProjectModel.findById(scope.projectId);
    if (!project || project.organizationId !== caller.organizationId) {
      return false;
    }
    return ProjectAccessModel.userCanAccessProject({
      project,
      userId: caller.userId,
      organizationId: caller.organizationId,
    });
  }

  /**
   * Authorize a caller for a row and return it, else null. Read and delete share
   * the rule: the author for a personal file, or anyone with access to the owning
   * project for a project file.
   */
  private async authorizedFile(params: {
    ref: string;
    organizationId: string;
    userId: string;
  }): Promise<PersistedFile | null> {
    // a non-UUID ref is never a row id (and would error the uuid column query).
    if (!UUID_RE.test(params.ref)) return null;
    const file = await FileModel.findById(params.ref);
    if (!file || file.organizationId !== params.organizationId) return null;
    if (file.projectId) {
      const project = await ProjectModel.findById(file.projectId);
      if (!project) return null;
      const canAccess = await ProjectAccessModel.userCanAccessProject({
        project,
        userId: params.userId,
        organizationId: params.organizationId,
      });
      return canAccess ? file : null;
    }
    return file.userId === params.userId ? file : null;
  }

  /** Is this project in the caller's org? (admin-oversight read gate) */
  private async projectInOrg(
    projectId: string,
    ctx: { organizationId: string },
  ): Promise<boolean> {
    const project = await ProjectModel.findById(projectId);
    return !!project && project.organizationId === ctx.organizationId;
  }

  /** Read + build a ResolvedFile for an untracked object (after authorization). */
  private async readObjectResolved(
    parsed: { scope: RefScope; key: string },
    store: BlobProviderObjectStore,
  ): Promise<ResolvedFile | null> {
    if (!(await this.objectRefOwned(parsed, store))) return null;
    let data: Buffer;
    try {
      data = await store.read(parsed.key);
    } catch (error) {
      // a path escaping the root reads as "not found", not a 500.
      if (error instanceof UnsafePathError) return null;
      throw error;
    }
    const name = keyName(parsed.key);
    return {
      id: null,
      filename: name,
      mimeType: resolveArtifactMime({
        buffer: data,
        claimed: mimeFromExtension(name),
      }),
      data,
    };
  }

  /** Build a ResolvedFile for a persisted row (after authorization). */
  private async rowToResolved(file: PersistedFile): Promise<ResolvedFile> {
    return {
      id: file.id,
      filename: file.filename,
      mimeType: file.mimeType,
      data: await readRowBytes(file),
    };
  }

  /**
   * The owner scope a new file's bytes go under (only resolved for a store). A
   * no-project file is nested under its conversation (`<email>/<conversationId>`);
   * a headless write (no conversation) falls back to the flat `<email>` folder.
   */
  private async resolveScope(params: {
    userId: string;
    projectId: string | null;
    conversationId: string | null;
    appId?: string | null;
  }): Promise<OwnerScope> {
    if (params.projectId) {
      const scope = await this.projectScope(params.projectId);
      if (!scope) {
        throw new Error(`project ${params.projectId} not found for file write`);
      }
      return scope;
    }
    const scope = await this.userScope(
      params.userId,
      params.conversationId,
      params.appId ?? null,
    );
    if (!scope) throw new Error(`user ${params.userId} has no email`);
    return scope;
  }

  /**
   * The rows one owner scope contains — the single place the three scopes map
   * to their listing query, so `search` and the by-filename `my_file`
   * resolution can never disagree about what a scope holds.
   */
  private async listRowsInScope(params: {
    organizationId: string;
    userId: string;
    scope: FileSearchScope | MyFileScope;
  }): Promise<SandboxArtifactRow[]> {
    const { organizationId, userId, scope } = params;
    if (scope.kind === "project") {
      return await FileModel.listByProject({
        organizationId,
        projectId: scope.projectId,
      });
    }
    if (scope.kind === "app") {
      return await FileModel.listByAppAndUser({
        organizationId,
        userId,
        appId: scope.appId,
      });
    }
    return await FileModel.listNoProjectByConversation({
      organizationId,
      userId,
      conversationId: scope.conversationId,
    });
  }

  // the folder is the project's immutable slug, so a rename never moves files.
  private async projectScope(projectId: string): Promise<OwnerScope | null> {
    const project = await ProjectModel.findById(projectId);
    return project ? { kind: "project", projectId, label: project.slug } : null;
  }

  private async userScope(
    userId: string,
    conversationId: string | null = null,
    appId: string | null = null,
  ): Promise<OwnerScope | null> {
    // A service account has no email; its folder name has no "@", so it can
    // never be a person's folder.
    const serviceAccountId = serviceAccountIdFromUserId(userId);
    if (serviceAccountId) {
      return {
        kind: "user",
        userId,
        label: `service-account-${serviceAccountId}`,
        conversationId,
        appId,
      };
    }
    const email = await UserModel.getEmailById(userId);
    return email
      ? { kind: "user", userId, label: email, conversationId, appId }
      : null;
  }

  private async readBytes(
    file: PersistedFile,
  ): Promise<ResolvedMyFile | MyFileResolutionError> {
    try {
      return {
        fileId: file.id,
        data: await readRowBytes(file),
        mimeType: file.mimeType,
        originalName: file.filename,
      };
    } catch (error) {
      if (error instanceof FileBytesMissingError)
        return { error: "missing_bytes" };
      throw error;
    }
  }
}

export const fileStore = new FileStore();

// === internal ===

/** Prefix marking an opaque object ref (`obj_…`) vs a row UUID. @public */
export const OBJECT_REF_PREFIX = "obj_";
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** How many object-store deletes a project purge has in flight at once. */
const PROJECT_BYTE_PURGE_CHUNK = 25;

/**
 * Record one object the purge could not remove. `objectKey` is the whole point:
 * the `files` row that named it is destroyed in the same transaction, so this
 * line is the only remaining way to locate the leftover bytes. The counter
 * exists because a log line nobody greps for is not an alert — an object store
 * that is down fails every delete in the purge, and that has to be visible
 * without anyone reading logs.
 */
function logOrphan(
  err: unknown,
  target: { organizationId: string; projectId: string },
  blob: ExternalBytes,
): void {
  logger.warn(
    {
      err,
      ...target,
      provider: blob.storageProvider,
      blobProviderId: blob.blobProviderId,
      objectKey: blob.objectKey,
    },
    "Failed to delete stored file contents for a permanently deleted project; the object is now orphaned",
  );
  metrics.fileStorage.reportOrphanedObject({
    provider: blob.storageProvider ?? "db",
    scope: "project",
  });
}

function toListItem(
  row: SandboxArtifactRow,
  projectName: string | null,
): SandboxFileListItem {
  return {
    id: row.id,
    downloadRef: row.id,
    filename: row.filename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt,
    downloadable: true,
    projectId: row.projectId,
    projectName,
  };
}

/** Opaque download handle for an untracked object: `obj_` + base64url({scope,key}). */
function encodeObjectRef(scope: RefScope, key: string): string {
  return (
    OBJECT_REF_PREFIX +
    Buffer.from(JSON.stringify({ s: scope, k: key }), "utf8").toString(
      "base64url",
    )
  );
}

/**
 * Decode + validate an object ref into its owner scope and opaque key. Returns
 * null for a non-`obj_` ref or any malformed payload; the key itself is validated
 * by the store on read. Callers treat null as "not an object ref".
 */
function parseObjectRef(ref: string): { scope: RefScope; key: string } | null {
  if (!ref.startsWith(OBJECT_REF_PREFIX)) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(
      Buffer.from(ref.slice(OBJECT_REF_PREFIX.length), "base64url").toString(
        "utf8",
      ),
    );
  } catch {
    return null;
  }
  if (typeof decoded !== "object" || decoded === null) return null;
  const { s, k } = decoded as { s?: unknown; k?: unknown };
  if (typeof k !== "string" || !k) return null;
  if (typeof s !== "object" || s === null) return null;
  const scope = s as { kind?: unknown; userId?: unknown; projectId?: unknown };
  if (scope.kind === "user" && typeof scope.userId === "string") {
    return { scope: { kind: "user", userId: scope.userId }, key: k };
  }
  if (scope.kind === "project" && typeof scope.projectId === "string") {
    return { scope: { kind: "project", projectId: scope.projectId }, key: k };
  }
  return null;
}

/** The basename of an object key (its display filename). */
function keyName(key: string): string {
  return key.split("/").pop() ?? key;
}

/**
 * Why the browser editor refuses a file, or null when it may be written. The
 * instructions file is edited only through its own owner/admin-gated route (it
 * is injected into every chat's system prompt).
 */
function refuseTextEdit(params: {
  projectScoped: boolean;
  filename: string;
  mimeType: string;
  data: Buffer;
}): { error: "reserved" | "not_editable" | "too_large" } | null {
  if (
    params.projectScoped &&
    params.filename === PROJECT_INSTRUCTIONS_FILENAME
  ) {
    return { error: "reserved" };
  }
  if (
    !isEditableTextFile({
      filename: params.filename,
      mimeType: params.mimeType,
    })
  ) {
    return { error: "not_editable" };
  }
  if (params.data.byteLength > EDITABLE_TEXT_FILE_MAX_BYTES) {
    return { error: "too_large" };
  }
  return null;
}
