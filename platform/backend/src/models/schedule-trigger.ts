import { firstAvailableNumberedName } from "@archestra/shared/utils";
import { Cron } from "croner";
import {
  and,
  count,
  desc,
  eq,
  ilike,
  inArray,
  ne,
  type SQL,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import db, { schema, type Transaction } from "@/database";
import { notDeleted } from "@/database/schemas/soft-deletable-table";
import { decodeCursor } from "@/database/utils/pagination";
import type {
  InsertScheduleTrigger,
  LabelWithDetails,
  ScheduleTrigger,
  UpdateScheduleTrigger,
} from "@/types";
import { InsertScheduleTriggerSchema } from "@/types";
import {
  normalizeCronExpression,
  normalizeTimezone,
} from "@/utils/schedule-trigger";
import { escapeLikePattern } from "@/utils/sql-search";
import { ScheduleTriggerLabelModel } from "./entity-labels";
import { ownedBy, ownerColumnValues } from "./principal-owner";
import { belongsToLiveProject } from "./project";

type ScheduleTriggerListFilters = {
  organizationId: string;
  limit?: number;
  offset?: number;
  cursor?: string;
  enabled?: boolean;
  agentIds?: string[];
  actorUserId?: string;
  actorUserIds?: string[];
  excludeActorUserId?: string;
  name?: string;
  projectId?: string;
};

class ScheduleTriggerModel {
  static async countByOrganization(
    params: Pick<
      ScheduleTriggerListFilters,
      | "organizationId"
      | "enabled"
      | "agentIds"
      | "actorUserId"
      | "actorUserIds"
      | "excludeActorUserId"
      | "name"
      | "projectId"
    >,
  ): Promise<number> {
    const filters = buildListFilters(params);
    if (!filters) return 0;

    const [result] = await db
      .select({ count: count() })
      .from(schema.scheduleTriggersTable)
      .where(and(...filters));

    return result?.count ?? 0;
  }

  static async listByOrganization(
    params: ScheduleTriggerListFilters,
  ): Promise<(ScheduleTrigger & { cursorCreatedAt: string })[]> {
    const filters = buildListFilters(params);
    if (!filters) return [];

    const position = decodeCursor(params.cursor);
    if (
      position &&
      z.uuid().safeParse(position.id).success &&
      !Number.isNaN(Date.parse(position.value))
    ) {
      filters.push(
        sql`(${schema.scheduleTriggersTable.createdAt}, ${schema.scheduleTriggersTable.id}) < (${position.value}::timestamptz, ${position.id}::uuid)`,
      );
    }

    let query = db
      .select({
        ...triggerColumns(),
        // Preserve PostgreSQL microseconds when encoding the next page.
        cursorCreatedAt: sql<string>`${schema.scheduleTriggersTable.createdAt}::text`,
        actor: actorColumns(),
        agent: agentColumns(),
      })
      .from(schema.scheduleTriggersTable)
      .leftJoin(
        schema.usersTable,
        eq(schema.scheduleTriggersTable.actorUserId, schema.usersTable.id),
      )
      .innerJoin(
        schema.agentsTable,
        and(
          eq(schema.scheduleTriggersTable.agentId, schema.agentsTable.id),
          notDeleted(schema.agentsTable),
        ),
      )
      .where(and(...filters))
      .orderBy(
        desc(schema.scheduleTriggersTable.createdAt),
        desc(schema.scheduleTriggersTable.id),
      )
      .$dynamic();

    if (params.limit !== undefined) {
      query = query.limit(params.limit);
    }

    if (params.offset !== undefined) {
      query = query.offset(params.offset);
    }

    const triggers = await query;
    const labels = await ScheduleTriggerLabelModel.getLabelsForMany(
      triggers.map((trigger) => trigger.id),
    );
    return triggers.map((trigger) => ({
      ...trigger,
      labels: labels.get(trigger.id) ?? [],
    }));
  }

  static async findById(id: string): Promise<ScheduleTrigger | null> {
    const [trigger] = await db
      .select({
        ...triggerColumns(),
        actor: actorColumns(),
        agent: agentColumns(),
      })
      .from(schema.scheduleTriggersTable)
      .leftJoin(
        schema.usersTable,
        eq(schema.scheduleTriggersTable.actorUserId, schema.usersTable.id),
      )
      .innerJoin(
        schema.agentsTable,
        and(
          eq(schema.scheduleTriggersTable.agentId, schema.agentsTable.id),
          notDeleted(schema.agentsTable),
        ),
      )
      .where(eq(schema.scheduleTriggersTable.id, id));

    if (!trigger) return null;
    return {
      ...trigger,
      labels: await ScheduleTriggerLabelModel.getLabelsFor(trigger.id),
    };
  }

  static async create(
    data:
      | InsertScheduleTrigger
      | (Omit<InsertScheduleTrigger, "name"> & {
          projectId: string;
          agentName: string;
        }),
    /** Written with the row, so it never exists without its IaC lock label. */
    labels: LabelWithDetails[] = [],
  ): Promise<ScheduleTrigger> {
    const created = await db.transaction(async (tx) => {
      const row =
        "agentName" in data
          ? await (async () => {
              const { agentName, ...values } = data;
              const base = `Scheduled ${agentName} run`;
              // Serialize automatic names in this project until the insert commits.
              await tx
                .select({ id: schema.projectsTable.id })
                .from(schema.projectsTable)
                .where(eq(schema.projectsTable.id, values.projectId))
                .for("no key update");
              const table = schema.scheduleTriggersTable;
              const taken = await tx
                .select({ name: table.name })
                .from(table)
                .where(
                  and(
                    eq(table.projectId, values.projectId),
                    ilike(table.name, `${escapeLikePattern(base)}%`),
                  ),
                );
              return insertScheduleTrigger(tx, {
                ...values,
                name: firstAvailableNumberedName(
                  base,
                  taken.map((row) => row.name),
                ),
              });
            })()
          : await insertScheduleTrigger(tx, data);
      if (labels.length)
        await ScheduleTriggerLabelModel.syncLabels(row.id, labels, tx);
      return row;
    });
    return (await ScheduleTriggerModel.findById(created.id)) ?? created;
  }

  static async update(
    id: string,
    data: Partial<UpdateScheduleTrigger>,
  ): Promise<ScheduleTrigger | null> {
    const table = schema.scheduleTriggersTable;
    const [updated] = await db
      .update(table)
      .set({
        ...data,
        // Resuming a paused trigger counts its schedule from now, so the time
        // it spent paused does not fire a catch-up run on the next tick. The
        // timestamp comes from the app, not the database's now(): recordDueRun
        // claims a tick by matching lastExecutedAt exactly, and a JS Date has
        // no microseconds.
        ...(data.enabled === true &&
          data.lastExecutedAt === undefined && {
            lastExecutedAt: sql`case when ${table.enabled} then ${table.lastExecutedAt} else ${new Date()} end`,
          }),
        ...(data.cronExpression !== undefined && {
          cronExpression: normalizeCronExpression(data.cronExpression),
        }),
        ...(data.timezone !== undefined && {
          timezone: normalizeTimezone(data.timezone),
        }),
      })
      .where(eq(schema.scheduleTriggersTable.id, id))
      .returning({ id: schema.scheduleTriggersTable.id });

    if (!updated) {
      return null;
    }

    return await ScheduleTriggerModel.findById(updated.id);
  }

  /** Ids of the schedules a project holds or an agent runs, deleted ones included. */
  static async findIdsBy(
    params: { projectId: string } | { agentId: string },
  ): Promise<string[]> {
    const table = schema.scheduleTriggersTable;
    const rows = await db
      .select({ id: table.id })
      .from(table)
      .where(
        "projectId" in params
          ? eq(table.projectId, params.projectId)
          : eq(table.agentId, params.agentId),
      );
    return rows.map((row) => row.id);
  }

  /**
   * Make another person the one a trigger runs as, and pause it: it would
   * otherwise start running with that person's access before they agreed to
   * it. False when it no longer runs as `previousActorId`.
   */
  static async handOff(params: {
    id: string;
    organizationId: string;
    previousActorId: string;
    actorId: string;
  }): Promise<boolean> {
    const triggers = schema.scheduleTriggersTable;
    const rows = await db
      .update(triggers)
      .set({
        actingUserId: params.actorId,
        actingServiceAccountId: null,
        enabled: false,
      })
      .where(
        and(
          eq(triggers.id, params.id),
          eq(triggers.organizationId, params.organizationId),
          ownedBy(
            {
              userId: triggers.actingUserId,
              serviceAccountId: triggers.actingServiceAccountId,
            },
            params.previousActorId,
          ),
        ),
      )
      .returning({ id: triggers.id });
    return rows.length === 1;
  }

  static async delete(id: string): Promise<boolean> {
    const result = await db
      .delete(schema.scheduleTriggersTable)
      .where(eq(schema.scheduleTriggersTable.id, id))
      .returning({ id: schema.scheduleTriggersTable.id });

    return result.length > 0;
  }

  static async findDueTriggers(now: Date): Promise<ScheduleTrigger[]> {
    const enabledTriggers = await db
      .select({
        ...triggerColumns(),
        actor: actorColumns(),
        agent: agentColumns(),
      })
      .from(schema.scheduleTriggersTable)
      .leftJoin(
        schema.usersTable,
        eq(schema.scheduleTriggersTable.actorUserId, schema.usersTable.id),
      )
      .innerJoin(
        schema.agentsTable,
        and(
          eq(schema.scheduleTriggersTable.agentId, schema.agentsTable.id),
          notDeleted(schema.agentsTable),
        ),
      )
      .where(
        and(
          eq(schema.scheduleTriggersTable.enabled, true),
          // A soft-deleted project pauses its scheduled tasks: the trigger row
          // is retained (hidden with the project) but never picked up — the
          // same stance as the notDeleted(agents) join above. Filtered in SQL,
          // so hidden triggers never enter the fetch-and-iterate set below.
          belongsToLiveProject(schema.scheduleTriggersTable.projectId),
        ),
      );

    const dueTriggers: ScheduleTrigger[] = [];
    for (const trigger of enabledTriggers) {
      try {
        const cron = new Cron(normalizeCronExpression(trigger.cronExpression), {
          mode: "5-part",
          paused: true,
          timezone: normalizeTimezone(trigger.timezone),
        });
        const from = trigger.lastExecutedAt ?? trigger.createdAt;
        const nextRun = cron.nextRun(from);
        if (nextRun && nextRun <= now) {
          dueTriggers.push(trigger);
        }
      } catch {
        // Skip triggers with invalid cron expressions
      }
    }

    return dueTriggers;
  }

  static async markExecuted(id: string, now: Date): Promise<void> {
    await db
      .update(schema.scheduleTriggersTable)
      .set({ lastExecutedAt: now })
      .where(eq(schema.scheduleTriggersTable.id, id));
  }

  static async findByIdForAudit(
    id: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const trigger = await ScheduleTriggerModel.findById(id);
    if (!trigger || trigger.organizationId !== organizationId) return null;

    return {
      id: trigger.id,
      name: trigger.name,
      projectId: trigger.projectId,
      agentId: trigger.agentId,
      agentName: trigger.agent?.name ?? null,
      messageTemplate: trigger.messageTemplate,
      cronExpression: trigger.cronExpression,
      timezone: trigger.timezone,
      enabled: trigger.enabled,
      actorUserId: trigger.actorUserId,
      lastExecutedAt: trigger.lastExecutedAt?.toISOString() ?? null,
      createdAt: trigger.createdAt.toISOString(),
    };
  }
}

export default ScheduleTriggerModel;

async function insertScheduleTrigger(
  executor: typeof db | Transaction,
  values: InsertScheduleTrigger,
) {
  const { actorUserId, ...parsed } = InsertScheduleTriggerSchema.parse(values);
  const actor = ownerColumnValues(actorUserId);
  const [created] = await executor
    .insert(schema.scheduleTriggersTable)
    .values({
      ...parsed,
      actingUserId: actor.userId,
      actingServiceAccountId: actor.serviceAccountId,
      cronExpression: normalizeCronExpression(parsed.cronExpression),
      timezone: normalizeTimezone(parsed.timezone),
    })
    .returning();
  return created;
}

function buildListFilters(
  params: Pick<
    ScheduleTriggerListFilters,
    | "organizationId"
    | "enabled"
    | "agentIds"
    | "actorUserId"
    | "actorUserIds"
    | "excludeActorUserId"
    | "name"
    | "projectId"
  >,
): SQL[] | null {
  if (
    (params.agentIds !== undefined && params.agentIds.length === 0) ||
    (params.actorUserIds !== undefined && params.actorUserIds.length === 0)
  ) {
    return null;
  }

  const filters: SQL[] = [
    eq(schema.scheduleTriggersTable.organizationId, params.organizationId),
    sql`EXISTS (
      SELECT 1 FROM ${schema.agentsTable}
      WHERE ${schema.agentsTable.id} = ${schema.scheduleTriggersTable.agentId}
        AND ${schema.agentsTable.deletedAt} IS NULL
    )`,
    // Triggers of a soft-deleted project are hidden with it, like the deleted
    // agents above. Direct-by-id access (incl. run-now) is closed off separately
    // in `findAccessibleScheduleTriggerOrThrow`
    // (services/schedule-trigger-access.ts).
    belongsToLiveProject(schema.scheduleTriggersTable.projectId),
  ];

  if (params.enabled !== undefined) {
    filters.push(eq(schema.scheduleTriggersTable.enabled, params.enabled));
  }

  if (params.agentIds !== undefined && params.agentIds.length > 0) {
    filters.push(
      inArray(schema.scheduleTriggersTable.agentId, params.agentIds),
    );
  }

  if (params.actorUserId !== undefined) {
    filters.push(
      eq(schema.scheduleTriggersTable.actorUserId, params.actorUserId),
    );
  }

  if (params.actorUserIds !== undefined && params.actorUserIds.length > 0) {
    filters.push(
      inArray(schema.scheduleTriggersTable.actorUserId, params.actorUserIds),
    );
  }

  if (params.excludeActorUserId !== undefined) {
    filters.push(
      ne(schema.scheduleTriggersTable.actorUserId, params.excludeActorUserId),
    );
  }

  if (params.name) {
    filters.push(
      ilike(
        schema.scheduleTriggersTable.name,
        `%${escapeLikePattern(params.name)}%`,
      ),
    );
  }

  if (params.projectId !== undefined) {
    filters.push(eq(schema.scheduleTriggersTable.projectId, params.projectId));
  }

  return filters;
}

function triggerColumns() {
  return {
    id: schema.scheduleTriggersTable.id,
    organizationId: schema.scheduleTriggersTable.organizationId,
    name: schema.scheduleTriggersTable.name,
    agentId: schema.scheduleTriggersTable.agentId,
    projectId: schema.scheduleTriggersTable.projectId,
    messageTemplate: schema.scheduleTriggersTable.messageTemplate,
    cronExpression: schema.scheduleTriggersTable.cronExpression,
    timezone: schema.scheduleTriggersTable.timezone,
    enabled: schema.scheduleTriggersTable.enabled,
    actorUserId: schema.scheduleTriggersTable.actorUserId,
    lastExecutedAt: schema.scheduleTriggersTable.lastExecutedAt,
    createdAt: schema.scheduleTriggersTable.createdAt,
  };
}

function actorColumns() {
  return {
    id: schema.usersTable.id,
    name: schema.usersTable.name,
    email: schema.usersTable.email,
  };
}

function agentColumns() {
  return {
    id: schema.agentsTable.id,
    name: schema.agentsTable.name,
    agentType: schema.agentsTable.agentType,
    usesRuntime: sql<boolean>`${schema.agentsTable.runtime} IS NOT NULL`,
  };
}
