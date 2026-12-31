// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import {
  and,
  asc,
  count,
  eq,
  gt,
  inArray,
  isNull,
  notExists,
  or,
} from "drizzle-orm";
import db, { schema } from "@/database";
import type {
  DelegationScope,
  SelectServiceAccountDelegation,
} from "@/types/service-account-delegation";
import { ownerColumnValues } from "./principal-owner";

const table = schema.serviceAccountDelegationsTable;

class ServiceAccountDelegationModel {
  static async findByServiceAccountId(params: {
    serviceAccountId: string;
    organizationId: string;
  }): Promise<SelectServiceAccountDelegation | null> {
    const [row] = await db
      .select()
      .from(table)
      .where(
        and(
          eq(table.serviceAccountId, params.serviceAccountId),
          eq(table.organizationId, params.organizationId),
        ),
      );
    return row ?? null;
  }

  /** The delegations that name this person, oldest first. */
  static async listForUser(params: {
    userId: string;
    organizationId: string;
  }): Promise<SelectServiceAccountDelegation[]> {
    return db
      .select()
      .from(table)
      .where(
        and(
          eq(table.userId, params.userId),
          eq(table.organizationId, params.organizationId),
        ),
      )
      .orderBy(asc(table.createdAt));
  }

  /**
   * Propose (or re-propose) a delegation. An approval survives only when the
   * person and the agents are exactly the ones approved: anything else is a
   * new request the person has not seen.
   */
  static async upsert(params: {
    serviceAccountId: string;
    organizationId: string;
    userId: string;
    agentIds: string[];
    /** Principal id of who proposed it: a person or a service account. */
    createdBy: string;
  }): Promise<SelectServiceAccountDelegation> {
    const agentIds = [...new Set(params.agentIds)].sort();
    const current =
      await ServiceAccountDelegationModel.findByServiceAccountId(params);
    const unchanged =
      current !== null &&
      current.userId === params.userId &&
      sameIds(current.agentIds, agentIds);
    if (unchanged) return current;
    const creator = ownerColumnValues(params.createdBy);

    const [row] = await db
      .insert(table)
      .values({
        serviceAccountId: params.serviceAccountId,
        organizationId: params.organizationId,
        userId: params.userId,
        agentIds,
        createdBy: creator.userId,
        createdByServiceAccountId: creator.serviceAccountId,
      })
      .onConflictDoUpdate({
        target: table.serviceAccountId,
        set: {
          userId: params.userId,
          agentIds,
          approvedScope: null,
          approvedAt: null,
          createdBy: creator.userId,
          createdByServiceAccountId: creator.serviceAccountId,
        },
      })
      .returning();
    return row;
  }

  static async delete(params: {
    serviceAccountId: string;
    organizationId: string;
  }): Promise<boolean> {
    const rows = await db
      .delete(table)
      .where(
        and(
          eq(table.serviceAccountId, params.serviceAccountId),
          eq(table.organizationId, params.organizationId),
        ),
      )
      .returning({ id: table.serviceAccountId });
    return rows.length > 0;
  }

  /** Record the person's approval of `scope`, or withdraw it with null. */
  static async setApproval(params: {
    serviceAccountId: string;
    organizationId: string;
    userId: string;
    scope: DelegationScope | null;
  }): Promise<SelectServiceAccountDelegation | null> {
    const [row] = await db
      .update(table)
      .set({
        approvedScope: params.scope,
        approvedAt: params.scope ? new Date() : null,
      })
      .where(
        and(
          eq(table.serviceAccountId, params.serviceAccountId),
          eq(table.organizationId, params.organizationId),
          // Only ever the person the delegation names.
          eq(table.userId, params.userId),
        ),
      )
      .returning();
    return row ?? null;
  }

  /**
   * The scope as it is now: the agents' current versions, the account's
   * federated credentials, and the schedules and webhook triggers that run
   * as it. Agents that no
   * longer exist are left out, so a deleted agent reads as changed.
   */
  static async getLiveScope(params: {
    serviceAccountId: string;
    organizationId: string;
    agentIds: string[];
  }): Promise<DelegationScope> {
    const [agents, credentials, schedules, webhookTriggers] = await Promise.all(
      [
        params.agentIds.length === 0
          ? []
          : db
              .select({
                id: schema.agentsTable.id,
                version: schema.agentsTable.latestVersion,
              })
              .from(schema.agentsTable)
              .where(
                and(
                  inArray(schema.agentsTable.id, params.agentIds),
                  eq(schema.agentsTable.organizationId, params.organizationId),
                  // A deleted agent reads as missing, and so as changed.
                  isNull(schema.agentsTable.deletedAt),
                ),
              ),
        db
          .select({
            id: schema.serviceAccountFederatedCredentialsTable.id,
            providerId:
              schema.serviceAccountFederatedCredentialsTable.providerId,
            audience: schema.serviceAccountFederatedCredentialsTable.audience,
            subject: schema.serviceAccountFederatedCredentialsTable.subject,
            claimConditions:
              schema.serviceAccountFederatedCredentialsTable.claimConditions,
          })
          .from(schema.serviceAccountFederatedCredentialsTable)
          .where(
            eq(
              schema.serviceAccountFederatedCredentialsTable.serviceAccountId,
              params.serviceAccountId,
            ),
          )
          .orderBy(asc(schema.serviceAccountFederatedCredentialsTable.id)),
        ServiceAccountDelegationModel.listSchedules(params.serviceAccountId),
        ServiceAccountDelegationModel.listWebhookTriggers(
          params.serviceAccountId,
        ),
      ],
    );
    return {
      agentVersions: Object.fromEntries(
        agents.map((agent) => [agent.id, agent.version]),
      ),
      federatedCredentials: credentials,
      schedules: schedules.map(({ id, agentId, messageTemplate }) => ({
        id,
        agentId,
        messageTemplate,
      })),
      webhookTriggers: webhookTriggers.map(
        ({ id, agentId, instructions, fields }) => ({
          id,
          agentId,
          instructions,
          fields,
        }),
      ),
    };
  }

  /** The webhook triggers that run as the account: each one makes it act. */
  static async listWebhookTriggers(serviceAccountId: string) {
    const triggers = schema.webhookTriggersTable;
    return db
      .select({
        id: triggers.id,
        name: triggers.name,
        agentId: triggers.agentId,
        instructions: triggers.instructions,
        fields: triggers.fields,
      })
      .from(triggers)
      .where(eq(triggers.actingServiceAccountId, serviceAccountId))
      .orderBy(asc(triggers.id));
  }

  /** The schedules that run as the account: each one makes it act. */
  static async listSchedules(serviceAccountId: string) {
    const triggers = schema.scheduleTriggersTable;
    return db
      .select({
        id: triggers.id,
        name: triggers.name,
        projectId: triggers.projectId,
        agentId: triggers.agentId,
        messageTemplate: triggers.messageTemplate,
        cronExpression: triggers.cronExpression,
        timezone: triggers.timezone,
      })
      .from(triggers)
      .where(eq(triggers.actingServiceAccountId, serviceAccountId))
      .orderBy(asc(triggers.id));
  }

  /** Names of the organization's agents among `agentIds` that still exist. */
  static async getAgentNames(
    agentIds: string[],
    params: { organizationId: string },
  ): Promise<Map<string, string>> {
    if (agentIds.length === 0) return new Map();
    const rows = await db
      .select({ id: schema.agentsTable.id, name: schema.agentsTable.name })
      .from(schema.agentsTable)
      .where(
        and(
          inArray(schema.agentsTable.id, agentIds),
          eq(schema.agentsTable.organizationId, params.organizationId),
          isNull(schema.agentsTable.deletedAt),
        ),
      );
    return new Map(rows.map((row) => [row.id, row.name]));
  }

  /**
   * API keys of the account that still sign in: not issued by a token
   * exchange, not disabled, not expired. The token an Agent Runtime run of
   * the account is given for its own calls is not one: nobody holds it, it
   * lives in the run's pod and ends with the run.
   */
  static async countActiveKeys(serviceAccountId: string): Promise<number> {
    const tokens = schema.serviceAccountTokensTable;
    const runs = schema.agentRunsTable;
    const [row] = await db
      .select({ value: count() })
      .from(tokens)
      .where(
        and(
          eq(tokens.serviceAccountId, serviceAccountId),
          isNull(tokens.federatedCredentialId),
          eq(tokens.disabled, false),
          or(isNull(tokens.expiresAt), gt(tokens.expiresAt, new Date())),
          notExists(
            db
              .select({ id: runs.id })
              .from(runs)
              .where(eq(runs.gatewayTokenId, tokens.id)),
          ),
        ),
      );
    return row?.value ?? 0;
  }
}

function sameIds(a: string[], b: string[]): boolean {
  const left = [...a].sort();
  const right = [...b].sort();
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

export default ServiceAccountDelegationModel;
