import { createHash } from "node:crypto";
import config from "@/config";
import GuardrailsPolicyModel from "@/models/guardrails-policy";
import { beforeEach, describe, expect, test } from "@/test";
import { policyFiles, replayDraft } from "./policy";

const POLICY = `[policy]
version = 2

[[policy.tool]]
name = "mail__send"
delta = {}

[[policy.tool]]
name = "mail__read"
delta = {}

[[policy.authority]]
name = "hitl"
[policy.authority.permits]
attention = ["human-approval"]

[externals.authorities.hitl]
builtin = "hitl"
`;

const DRAFT = {
  rules: `[[policy.tool]]
name = "mail__send"
delta = {}
requires = { attention = ["human-approval"] }
`,
  risk: "mcp/mail/send {}\nexpect authority hitl\n",
  allowed: "mcp/mail/read {}\nexpect allow\n",
};

describe("a draft of policy rules", () => {
  let organizationId: string;
  beforeEach(async ({ makeOrganization, makeUser }) => {
    config.openappa.enabled = true;
    organizationId = (await makeOrganization()).id;
    await GuardrailsPolicyModel.save({
      organizationId,
      updatedBy: (await makeUser()).id,
      content: POLICY,
      contentHash: createHash("sha256").update(POLICY).digest("hex"),
      expectedRevision: 0,
    });
  });

  test("its traces run on the policy in force and with the rules, which are saved nowhere", async () => {
    expect(await replayDraft(organizationId, DRAFT)).toEqual({
      ran: {
        current: {
          risk: { failed: expect.any(String) },
          allowed: "passed",
        },
        proposed: { risk: "passed", allowed: "passed" },
        repository: null,
      },
    });
    const latest = await GuardrailsPolicyModel.findLatest(organizationId);
    expect(latest).toMatchObject({ content: POLICY, revision: 1 });
  });

  test("rules the policy cannot hold end as a trace that cannot run", async () => {
    const replay = await replayDraft(organizationId, {
      ...DRAFT,
      rules: `${DRAFT.rules}no_such_key = 1\n`,
    });
    expect(replay).toMatchObject({
      ran: {
        current: { allowed: "passed" },
        proposed: { risk: { cannot_run: expect.any(String) } },
      },
    });
  });

  test("the Curator reads the root as written", async () => {
    const files = await policyFiles(organizationId);
    expect(files[0]).toMatchObject({ path: "policy/appa.toml", text: POLICY });
  });

  test("with guardrails off there is nothing to try rules on", async () => {
    config.openappa.enabled = false;
    expect(await replayDraft(organizationId, DRAFT)).toBe("no_policy");
    expect(await policyFiles(organizationId)).toEqual([]);
  });
});
