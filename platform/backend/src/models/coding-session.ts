import { and, asc, eq, isNull, notInArray, sql } from "drizzle-orm";
import db, { schema, type Transaction } from "@/database";
import type {
  CodingSessionClientId,
  CodingSessionFileEntry,
  CodingSessionMinerState,
  PutCodingSessionBody,
} from "@/types/session-upload";
import TaskModel from "./task";

/**
 * The coding sessions that people's `archestra` programs uploaded, and their
 * files. Each person reads and writes only their own.
 */
class CodingSessionModel {
  /** The person's sessions, each with the files the deployment has. */
  static async findState(owner: Owner): Promise<
    Array<{
      clientId: CodingSessionClientId;
      sessionId: string;
      files: CodingSessionFileEntry[];
    }>
  > {
    const sessions = schema.codingSessionsTable;
    const files = schema.codingSessionFilesTable;
    const rows = await db
      .select({
        clientId: sessions.clientId,
        sessionId: sessions.sessionId,
        path: files.path,
        size: files.size,
        sha256: files.sha256,
      })
      .from(sessions)
      .innerJoin(files, eq(files.codingSessionId, sessions.id))
      .where(ownedBy(owner))
      .orderBy(asc(sessions.sessionId), asc(files.path));
    const bySession = new Map<
      string,
      {
        clientId: CodingSessionClientId;
        sessionId: string;
        files: CodingSessionFileEntry[];
      }
    >();
    for (const row of rows) {
      const key = `${row.clientId}/${row.sessionId}`;
      const session = bySession.get(key) ?? {
        clientId: row.clientId,
        sessionId: row.sessionId,
        files: [],
      };
      session.files.push({
        path: row.path,
        size: row.size,
        sha256: row.sha256,
      });
      bySession.set(key, session);
    }
    return [...bySession.values()];
  }

  /**
   * Stores a session's metadata and the files it has now. The deployment's
   * files that the session no longer has go. Returns the files it lacks at
   * their hash.
   */
  static async upsert(params: {
    owner: Owner;
    desktopDeviceId: string;
    clientId: CodingSessionClientId;
    sessionId: string;
    body: PutCodingSessionBody;
  }): Promise<string[]> {
    const sessions = schema.codingSessionsTable;
    const files = schema.codingSessionFilesTable;
    const { body } = params;
    return db.transaction(async (tx) => {
      const fields = {
        desktopDeviceId: params.desktopDeviceId,
        repo: body.repo,
        project: body.project,
        title: body.title,
        startedAt: body.startedAt,
        endedAt: body.endedAt,
        checkout: body.checkout,
        files: body.files,
      };
      const [session] = await tx
        .insert(sessions)
        .values({
          ...params.owner,
          clientId: params.clientId,
          sessionId: params.sessionId,
          ...fields,
        })
        .onConflictDoUpdate({
          target: [
            sessions.organizationId,
            sessions.userId,
            sessions.clientId,
            sessions.sessionId,
          ],
          set: { ...fields, updatedAt: new Date() },
        })
        .returning({ id: sessions.id });
      const paths = body.files.map(({ path }) => path);
      await tx
        .delete(files)
        .where(
          and(
            eq(files.codingSessionId, session.id),
            notInArray(files.path, paths),
          ),
        );
      const held = await tx
        .select({ path: files.path, sha256: files.sha256 })
        .from(files)
        .where(eq(files.codingSessionId, session.id));
      return body.files
        .filter(
          (file) =>
            !held.some(
              (have) => have.path === file.path && have.sha256 === file.sha256,
            ),
        )
        .map(({ path }) => path);
    });
  }

  /** The person's session, without the bytes of its files. */
  static async find(params: {
    owner: Owner;
    clientId: CodingSessionClientId;
    sessionId: string;
  }) {
    const sessions = schema.codingSessionsTable;
    const [row] = await db
      .select({
        id: sessions.id,
        organizationId: sessions.organizationId,
        userId: sessions.userId,
        sessionId: sessions.sessionId,
        files: sessions.files,
      })
      .from(sessions)
      .where(
        and(
          ownedBy(params.owner),
          eq(sessions.clientId, params.clientId),
          eq(sessions.sessionId, params.sessionId),
        ),
      );
    return row ?? null;
  }

  /** Stores a file's bytes (gzipped), replacing what the path had. */
  static async putFile(params: {
    codingSessionId: string;
    path: string;
    size: number;
    sha256: string;
    gzip: Buffer;
  }): Promise<void> {
    const files = schema.codingSessionFilesTable;
    const fields = {
      size: params.size,
      sha256: params.sha256,
      data: params.gzip,
    };
    await db
      .insert(files)
      .values({
        codingSessionId: params.codingSessionId,
        path: params.path,
        ...fields,
      })
      .onConflictDoUpdate({
        target: [files.codingSessionId, files.path],
        set: { ...fields, updatedAt: new Date() },
      });
  }

  /** A successful setup PUT closes the upload. Only an owner with a
   * transcript can start onboarding, once across all their devices. */
  static async finishUpload(owner: Owner): Promise<void> {
    const sessions = schema.codingSessionsTable;
    const files = schema.codingSessionFilesTable;
    const settings = schema.nocturneUserSettingsTable;
    await db.transaction(async (tx) => {
      const [transcript] = await tx
        .select({ firstTranscriptAt: files.createdAt })
        .from(sessions)
        .innerJoin(files, eq(files.codingSessionId, sessions.id))
        .where(
          and(
            ownedBy(owner),
            eq(files.path, sql`${sessions.sessionId} || '.jsonl'`),
          ),
        )
        .orderBy(asc(files.createdAt))
        .limit(1);
      if (!transcript) return;
      const [first] = await tx
        .insert(settings)
        .values({ ...owner, ...transcript })
        .onConflictDoUpdate({
          target: [settings.organizationId, settings.userId],
          set: { ...transcript, updatedAt: settings.updatedAt },
          setWhere: isNull(settings.firstTranscriptAt),
        })
        .returning({ userId: settings.userId });
      if (first) {
        await TaskModel.create(
          { taskType: "nocturne_onboarding", payload: owner },
          tx,
        );
      }
    });
  }

  /**
   * The sessions a nocturne run reviews: each person's newest `limit` (all
   * when `limit` is null) whose transcript arrived, newest first.
   */
  static async findForRun(
    organizationId: string,
    limit: number | null,
    userId?: string,
  ): Promise<Array<{ id: string; userId: string; sessionId: string }>> {
    const result = await db.execute<{
      id: string;
      user_id: string;
      session_id: string;
    }>(sql`
      select ranked.id, ranked.user_id, ranked.session_id from (
        select cs.id, cs.user_id, cs.session_id, row_number() over (
          partition by cs.user_id
          order by coalesce(cs.ended_at, cs.started_at, cs.created_at) desc, cs.id desc
        ) as n
        from ${schema.codingSessionsTable} cs
        where cs.organization_id = ${organizationId}
          ${userId === undefined ? sql`` : sql`and cs.user_id = ${userId}`}
          and exists (
            select 1 from ${schema.codingSessionFilesTable} f
            where f.coding_session_id = cs.id
              and f.path = cs.session_id || '.jsonl'
          )
      ) ranked
      where ${limit === null ? sql`true` : sql`ranked.n <= ${limit}`}
      order by ranked.user_id, ranked.n`);
    return result.rows.map((row) => ({
      id: row.id,
      userId: row.user_id,
      sessionId: row.session_id,
    }));
  }

  /** A session as the nocturne's review reads it, with its transcript's bytes. */
  static async findForMining(id: string) {
    const sessions = schema.codingSessionsTable;
    const files = schema.codingSessionFilesTable;
    const [row] = await db
      .select({
        id: sessions.id,
        organizationId: sessions.organizationId,
        userId: sessions.userId,
        sessionId: sessions.sessionId,
        repo: sessions.repo,
        project: sessions.project,
        title: sessions.title,
        minerState: sessions.minerState,
        sha256: files.sha256,
        gzip: files.data,
      })
      .from(sessions)
      .innerJoin(
        files,
        and(
          eq(files.codingSessionId, sessions.id),
          eq(files.path, sql`${sessions.sessionId} || '.jsonl'`),
        ),
      )
      .where(eq(sessions.id, id));
    return row ?? null;
  }

  static async saveMinerState(
    params: {
      id: string;
      minerState: CodingSessionMinerState;
    },
    tx?: Transaction,
  ): Promise<void> {
    const sessions = schema.codingSessionsTable;
    await (tx ?? db)
      .update(sessions)
      .set({ minerState: params.minerState })
      .where(eq(sessions.id, params.id));
  }

  /**
   * The Miner reviews every piece of the organization's sessions from scratch
   * next time; a piece it skipped as private stays skipped.
   */
  static async resetMinerStates(
    tx: Transaction,
    organizationId: string,
  ): Promise<void> {
    await tx.execute(sql`
      update coding_sessions cs set miner_state = jsonb_set(cs.miner_state, '{pieces}', (
        select coalesce(jsonb_object_agg(
          p.key, p.value || '{"record": null, "checkpoint": null}'::jsonb), '{}'::jsonb)
        from jsonb_each(cs.miner_state -> 'pieces') p
      ))
      where cs.organization_id = ${organizationId}
        and jsonb_typeof(cs.miner_state -> 'pieces') = 'object'`);
  }
}

export default CodingSessionModel;

// === internal ===

type Owner = { organizationId: string; userId: string };

function ownedBy(owner: Owner) {
  const sessions = schema.codingSessionsTable;
  return and(
    eq(sessions.organizationId, owner.organizationId),
    eq(sessions.userId, owner.userId),
  );
}
