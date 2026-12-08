import { randomUUID } from "node:crypto";
import { expect, test } from "@/test";
import { resolveAgentRuntimeCredentials } from "./credentials";
import { createRuntimeCredentialDefinition } from "./runtime-credentials";

test("reports a missing optional saved credential only to people who may set it up", async ({
  makeAdmin,
  makeMember,
  makeOrganization,
  makeUser,
}) => {
  const organization = await makeOrganization();
  const author = await makeAdmin();
  const member = await makeUser();
  await makeMember(author.id, organization.id, { role: "admin" });
  await makeMember(member.id, organization.id, { role: "member" });
  // Not shared with anyone: only its author may use it.
  await createRuntimeCredentialDefinition({
    organizationId: organization.id,
    userId: author.id,
    definition: {
      key: "docs-token",
      name: "Docs token",
      description: "",
      icon: null,
      allowPersonal: true,
      allowOrganization: false,
    },
    initialGrants: [],
  });
  const runtime = {
    agentId: randomUUID(),
    secretId: null,
    credentials: [
      {
        key: "DOCS_TOKEN",
        scope: "per_user" as const,
        credentialId: "docs-token",
        label: "Docs token",
        required: false,
      },
    ],
  };

  const authorRun = await resolveAgentRuntimeCredentials({
    runtime,
    organizationId: organization.id,
    userId: author.id,
  });
  const memberRun = await resolveAgentRuntimeCredentials({
    runtime,
    organizationId: organization.id,
    userId: member.id,
  });

  expect(authorRun.unavailable).toEqual([
    { key: "DOCS_TOKEN", label: "Docs token" },
  ]);
  // Only an administrator can share it with them, so a setup link would
  // lead nowhere.
  expect(memberRun.unavailable).toEqual([]);
  expect(memberRun.missing).toEqual([]);
});
