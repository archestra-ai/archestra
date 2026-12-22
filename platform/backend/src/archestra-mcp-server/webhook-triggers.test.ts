// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { getArchestraToolFullName } from "@archestra/shared";
import { vi } from "vitest";
import config from "@/config";
import { enterpriseTier } from "@/enterprise-tier";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { type ArchestraContext, executeArchestraTool } from ".";

const CREATE = getArchestraToolFullName("create_webhook_trigger");
const LIST = getArchestraToolFullName("list_webhook_triggers");
const UPDATE = getArchestraToolFullName("update_webhook_trigger");
const ENABLE = getArchestraToolFullName("enable_webhook_trigger");
const DELETE = getArchestraToolFullName("delete_webhook_trigger");

const textOf = (result: { content: unknown[] }) =>
  (result.content[0] as { text: string }).text;

describe("webhook trigger MCP tools", () => {
  let agentId: string;
  let context: ArchestraContext;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    config.webhookTriggers.enabled = true;
    vi.spyOn(enterpriseTier, "isCoreActive").mockReturnValue(true);
    const organizationId = (await makeOrganization()).id;
    const user = await makeUser();
    await makeMember(user.id, organizationId, { role: "admin" });
    const agent = await makeAgent({ organizationId, agentType: "agent" });
    agentId = agent.id;
    context = {
      agent: { id: agent.id, name: agent.name },
      userId: user.id,
      organizationId,
    };
  });

  afterEach(() => {
    config.webhookTriggers.enabled = false;
    vi.restoreAllMocks();
  });

  const createArgs = () => ({
    agentId,
    name: "Sentry issues",
    instructions: "Triage the new issue.",
    signatureScheme: "sentry",
    fields: { issueId: "/data/issue/id" },
  });

  test("a trigger made here starts disabled and without a secret", async () => {
    const created = await executeArchestraTool(CREATE, createArgs(), context);
    expect(created.isError).toBeFalsy();
    expect(created.structuredContent).toMatchObject({
      enabled: false,
      hasSecret: false,
    });
    const id = (created.structuredContent as { id: string }).id;

    // Only the REST API or Terraform can set a secret, so it cannot run yet.
    const enable = await executeArchestraTool(ENABLE, { id }, context);
    expect(enable.isError).toBe(true);
    expect(textOf(enable)).toMatch(/secret/i);

    const renamed = await executeArchestraTool(
      UPDATE,
      { id, name: "Sentry triage" },
      context,
    );
    expect(renamed.structuredContent).toMatchObject({ name: "Sentry triage" });

    const listed = await executeArchestraTool(LIST, { agentId }, context);
    expect(listed.structuredContent).toMatchObject({
      webhookTriggers: [expect.objectContaining({ id, name: "Sentry triage" })],
    });

    const deleted = await executeArchestraTool(DELETE, { id }, context);
    expect(deleted.structuredContent).toEqual({ success: true });
  });

  test("never accepts a secret", async () => {
    const created = await executeArchestraTool(
      CREATE,
      { ...createArgs(), secret: "a".repeat(64) },
      context,
    );
    expect(created.isError).toBe(true);
  });
});
