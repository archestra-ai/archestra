import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import config from "@/config";
import db, { schema } from "@/database";
import AuditLogModel from "@/models/audit-log";
import { auditLogExporter } from "@/observability/audit-log-export";
import { handleAuditLogExport } from "@/task-queue/handlers/audit-log-export-handler";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { SelectAuditLogSchema } from "@/types";

const originalEnabled = config.auditLog.otelEnabled;
const originalExporter = config.auditLog.otelExporter;
const originalIncludeActorIdentity = config.auditLog.otelIncludeActorIdentity;

// A real local collector: the OTLP exporter loads `http` through a dynamic
// ESM import, which request interceptors do not patch. `status` makes it
// refuse batches, standing in for an outage.
let collector: Server;
let received: { headers: IncomingHttpHeaders; body: OtlpLogsRequest }[];
let status: number;
beforeEach(async () => {
  received = [];
  status = 200;
  collector = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (status === 200) {
        received.push({
          headers: req.headers,
          body: JSON.parse(Buffer.concat(chunks).toString()),
        });
      }
      res.writeHead(status).end();
    });
  });
  collector.listen(0, "127.0.0.1");
  await once(collector, "listening");
  const { port } = collector.address() as AddressInfo;
  config.auditLog.otelEnabled = true;
  config.auditLog.otelExporter = {
    url: `http://127.0.0.1:${port}/v1/logs`,
    headers: { Authorization: "Bearer audit-token" },
  };
});
afterEach(async () => {
  config.auditLog.otelEnabled = originalEnabled;
  config.auditLog.otelExporter = originalExporter;
  config.auditLog.otelIncludeActorIdentity = originalIncludeActorIdentity;
  await auditLogExporter.shutdown();
  collector.close();
  await once(collector, "close");
});

const payload = {
  actorType: "system" as const,
  action: "agent.updated" as const,
  outcome: "denied" as const,
  occurredAt: new Date("2026-01-01T00:00:00Z"),
  resourceId: "audit-test-resource",
  httpMethod: "PATCH",
  httpRoute: "/api/agents/:id",
  httpStatus: 403,
  sourceIp: "192.0.2.1",
  actorEmail: "private@example.com",
  actorName: "Private name",
  resourceName: "Sensitive resource",
  httpPath: "/api/agents?token=private",
  userAgent: "private-agent",
  before: { secret: "old-secret" },
  after: { prompt: "private prompt", password: "new-secret" },
};

describe("audit OTLP export", () => {
  test("sends allowlisted metadata to the collector and clears the queue", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const row = await AuditLogModel.create({
      ...payload,
      organizationId: org.id,
    });
    expect(await isExportPending(row.id)).toBe(true);
    // Nothing leaves before the export task runs.
    expect(received).toHaveLength(0);

    await handleAuditLogExport();

    expect(received).toHaveLength(1);
    expect(received[0].headers.authorization).toBe("Bearer audit-token");
    const [record] = logRecords();
    expect(record.eventName).toBe("archestra.audit.agent.updated");
    expect(record.timeUnixNano).toBe(
      String(payload.occurredAt.getTime() * 1_000_000),
    );
    expect(attributes(record)).toMatchObject({
      "log.record.uid": row.id,
      "archestra.organization.id": org.id,
      "archestra.audit.event_sequence": String(row.eventSequence),
      "archestra.audit.outcome": "denied",
      "archestra.audit.resource_id": "audit-test-resource",
      "http.route": "/api/agents/:id",
      "http.response.status_code": "403",
      "client.address": "192.0.2.1",
    });
    expect(received[0].body.resourceLogs[0].scopeLogs[0].scope.name).toBe(
      "archestra-audit",
    );
    const serialized = JSON.stringify(received[0].body);
    for (const secret of [
      "private@example.com",
      "Private name",
      "Sensitive resource",
      "token=private",
      "private-agent",
      "old-secret",
      "private prompt",
      "new-secret",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(await isExportPending(row.id)).toBe(false);

    // A delivered event is not sent again.
    await handleAuditLogExport();
    expect(received).toHaveLength(1);
  });

  test("adds only the actor's email and name when actor identity is enabled", async ({
    makeOrganization,
  }) => {
    config.auditLog.otelIncludeActorIdentity = true;
    const org = await makeOrganization();
    await AuditLogModel.create({ ...payload, organizationId: org.id });
    await AuditLogModel.create({
      ...payload,
      actorEmail: null,
      actorName: null,
      organizationId: org.id,
    });

    await handleAuditLogExport();

    const [withActor, withoutActor] = logRecords().map(attributes);
    expect(withActor).toMatchObject({
      "archestra.audit.actor_email": "private@example.com",
      "archestra.audit.actor_name": "Private name",
    });
    expect(withoutActor).not.toHaveProperty("archestra.audit.actor_email");
    expect(withoutActor).not.toHaveProperty("archestra.audit.actor_name");
    const serialized = JSON.stringify(received);
    for (const secret of [
      "Sensitive resource",
      "token=private",
      "private-agent",
      "old-secret",
      "private prompt",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  test("keeps a refused batch queued and delivers it, in order, once the collector recovers", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const first = await AuditLogModel.create({
      ...payload,
      organizationId: org.id,
    });
    const second = await AuditLogModel.create({
      ...payload,
      organizationId: org.id,
    });

    status = 500;
    await expect(handleAuditLogExport()).resolves.toBeUndefined();
    expect(received).toHaveLength(0);
    expect(await isExportPending(first.id)).toBe(true);
    expect(await isExportPending(second.id)).toBe(true);

    status = 200;
    await handleAuditLogExport();
    expect(logRecords().map((r) => attributes(r)["log.record.uid"])).toEqual([
      first.id,
      second.id,
    ]);
    expect(await isExportPending(first.id)).toBe(false);
    expect(await isExportPending(second.id)).toBe(false);
  });

  test("drains a backlog larger than one batch in a single run", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    for (let i = 0; i < 5; i++) {
      await AuditLogModel.create({ ...payload, organizationId: org.id });
    }

    await handleAuditLogExport(undefined, undefined, { batchSize: 2 });

    expect(received).toHaveLength(3);
    expect(logRecords()).toHaveLength(5);
    expect((await AuditLogModel.getExportBacklog()).pending).toBe(0);
  });

  test("rows written while export is off are never queued", async ({
    makeOrganization,
  }) => {
    config.auditLog.otelEnabled = false;
    const org = await makeOrganization();
    const row = await AuditLogModel.create({
      ...payload,
      organizationId: org.id,
    });
    expect(await AuditLogModel.findById(row.id, org.id)).not.toBeNull();
    expect(await isExportPending(row.id)).toBe(false);

    // Turning export on later does not replay it.
    config.auditLog.otelEnabled = true;
    await handleAuditLogExport();
    expect(received).toHaveLength(0);
  });

  test("export is inactive without an endpoint", async ({
    makeOrganization,
  }) => {
    config.auditLog.otelExporter = null;
    const originalShared = config.observability.otel.exportEnabled;
    config.observability.otel.exportEnabled = false;
    try {
      expect(auditLogExporter.isActive()).toBe(false);
      const org = await makeOrganization();
      const row = await AuditLogModel.create({
        ...payload,
        organizationId: org.id,
      });
      expect(await isExportPending(row.id)).toBe(false);
    } finally {
      config.observability.otel.exportEnabled = originalShared;
    }
  });

  test("failed inserts never queue an audit event", async () => {
    await expect(
      AuditLogModel.create({ ...payload, organizationId: "missing-org" }),
    ).rejects.toThrow();
    expect((await AuditLogModel.getExportBacklog()).pending).toBe(0);
  });

  test("the API row shape does not expose export state", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const row = await AuditLogModel.create({
      ...payload,
      organizationId: org.id,
    });
    expect(SelectAuditLogSchema.parse(row)).not.toHaveProperty("exportPending");
  });
});

// === Helpers ===

type OtlpAnyValue = { stringValue?: string; intValue?: string | number };
type OtlpLogRecord = {
  timeUnixNano: string;
  eventName?: string;
  attributes: { key: string; value: OtlpAnyValue }[];
};
type OtlpLogsRequest = {
  resourceLogs: {
    scopeLogs: { scope: { name: string }; logRecords: OtlpLogRecord[] }[];
  }[];
};

function logRecords(): OtlpLogRecord[] {
  return received.flatMap(({ body }) =>
    body.resourceLogs.flatMap((r) => r.scopeLogs.flatMap((s) => s.logRecords)),
  );
}

function attributes(record: OtlpLogRecord): Record<string, string> {
  return Object.fromEntries(
    record.attributes.map(({ key, value }) => [
      key,
      String(value.stringValue ?? value.intValue),
    ]),
  );
}

async function isExportPending(id: string): Promise<boolean> {
  const [row] = await db
    .select({ exportPending: schema.auditLogsTable.exportPending })
    .from(schema.auditLogsTable)
    .where(eq(schema.auditLogsTable.id, id));
  return row.exportPending;
}
