---
name: archestra-dev-blob-storage
description: Use when a feature stores, reads, exports, or archives files or bytes outside Postgres (uploads, attachments, exports, archives, artifacts). Reuse the organization's blob providers; never add a storage env var, a cloud SDK client, or bucket settings of its own.
---

# Blob storage: reuse blob providers

Bytes kept outside Postgres always go through an organization's **blob
provider** (S3, GCS, Azure Blob, filesystem volume). Never add a storage env
var, a cloud SDK client, bucket or credential fields, or a local disk path.

## Pick the pattern

**Files with a row (uploads, attachments).** These follow the organization's
File Storage setting (Settings → Files).

- Write with `insertWithBytes` (a reserved folder) or `fileStore` (owner
  folders), from `backend/src/skills-sandbox/file-storage.ts` and
  `file-store.ts`.
- Read with `readRowBytes`.
- Remove with `removeStoredBytes`, after the row's delete commits.
- Row columns, as on `files`, `kb_files`, and `room_files`:
  - `storage_provider` (`db` or `blob_provider`), `data`, `object_key`
  - `blob_provider_id`, an FK with NO ACTION, plus the same CHECK.
- Give the feature its own folder in `RESERVED_FOLDERS`
  (`blob-provider-object-store.ts`). The name starts with `.`, so agents can't
  reach it.
- Count the table in `FileModel.countByBlobProvider`, which feeds the
  delete and move guards.
- If the table has no FK to the organization, also delete its rows in
  `purgeOrganizationBlobProviderFiles`.

**A destination of its own (exports, archives).**

- Store a `blob_provider_id` setting, as `cost_export` and `log_archive` do.
- Resolve it with `resolveBlobProvider`.
- List it in `usedBy` in `services/blob-provider.ts`.

## Rules

- Read and delete by the row's `blob_provider_id`, never by the current
  setting.
- Each write is a new object: put `randomUUID()` in the key and write with
  `ifAbsent: true`. Remove the replaced object only after the commit.
- Removing bytes is best effort, logged with the object key. It never fails
  the request.
- `isObjectMissing` means the object is gone. A missing bucket, volume, or
  credential is an error.
- A new provider type is one registry entry (`blob-providers/registry.ts`), a
  subclass, and its schemas. Run it against a real bucket before calling it
  done: put `ifAbsent`, listing past 1000 objects, get after delete.

## Tests

Use real providers from `backend/src/test/file-storage.ts`:
`storeFilesOnFilesystem` with `useFilesystemVolume`, or `storeFilesInS3` with
`useFakeS3`.

Admin docs: `docs/pages/admin/blob-providers.md`.
