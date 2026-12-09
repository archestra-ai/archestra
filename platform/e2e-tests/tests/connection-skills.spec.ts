import type { APIResponse, Response } from "@playwright/test";
import { ORGANIZATION_USE_GRANT, UI_BASE_URL } from "../consts";
import { expect, test } from "../fixtures";

test("connection loads skills without treating the proxy as a skill agent", async ({
  page,
  makeRandomString,
}) => {
  const skillName = makeRandomString(8, "connection-skill").toLowerCase();
  const skillResponse = await page.request.post(`${UI_BASE_URL}/api/skills`, {
    data: {
      // A gateway that reaches all skills publishes only organization-wide ones.
      initialGrants: [ORGANIZATION_USE_GRANT],
      content: `---\nname: ${skillName}\ndescription: Review a client connection.\n---\nReview the client connection settings.`,
    },
  });
  await expectOk(skillResponse);
  const skill = await skillResponse.json();
  const agentIds: string[] = [];
  const failedSkillRequests: string[] = [];
  const setupRequests: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/connection-setups"
    )
      setupRequests.push(request.url());
  });
  const trackSkillResponse = (response: Response) => {
    if (
      response.url().includes("/api/") &&
      response.url().includes("skill") &&
      !response.ok()
    ) {
      failedSkillRequests.push(`${response.status()} ${response.url()}`);
    }
  };
  page.on("response", trackSkillResponse);

  try {
    const proxyResponse = await page.request.get(
      `${UI_BASE_URL}/api/llm-proxy`,
    );
    await expectOk(proxyResponse);
    const proxy = await proxyResponse.json();
    const rejected = await page.request.get(`${UI_BASE_URL}/api/skills`, {
      params: { forAgentId: proxy.id },
    });
    expect(rejected.status()).toBe(400);
    expect((await rejected.json()).error.message).toBe(
      "This agent type does not expose skills",
    );

    const catalogResponse = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/skills",
    );
    await page.goto(`${UI_BASE_URL}/connection?clientId=claude-desktop`, {
      waitUntil: "domcontentloaded",
    });
    const catalog = await catalogResponse;
    await expectOk(catalog);
    expect((await catalog.json()).data).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: skill.id })]),
    );
    // The card's own control: the setup card's note names it too.
    await page
      .getByRole("complementary", { name: "What Claude Desktop gets" })
      .getByRole("button", { name: "Choose what to include" })
      .click();
    await expect(page.getByRole("switch", { name: /^Skills/ })).toBeChecked();
    await page.keyboard.press("Escape");
    const prepare = page.getByRole("button", { name: "Download installer" });
    await expect(prepare).toBeVisible();
    expect(setupRequests).toEqual([]);
    const download = page.waitForEvent("download");
    await prepare.click();
    expect((await download).suggestedFilename()).toBe(
      "Connect-Claude-Desktop.mcpb",
    );
    await expect(
      page.getByText("Downloaded. Install it within 15 minutes."),
    ).toBeVisible();
    expect(setupRequests).toHaveLength(1);
    await expect(
      page.getByText("This agent type does not expose skills"),
    ).toHaveCount(0);

    for (const agentType of ["agent", "mcp_gateway"] as const) {
      const resourcePage = await page.context().newPage();
      resourcePage.on("response", trackSkillResponse);
      const created = await resourcePage.request.post(
        `${UI_BASE_URL}/api/agents`,
        {
          data: {
            name: `${skillName}-${agentType}`,
            agentType,
          },
        },
      );
      await expectOk(created);
      const agent = await created.json();
      agentIds.push(agent.id);
      if (agentType === "mcp_gateway") {
        await expectOk(
          await resourcePage.request.put(
            `${UI_BASE_URL}/api/agents/${agent.id}/skills`,
            {
              data: { accessAllSkills: true, skillIds: [] },
            },
          ),
        );
      }
      const supported = await resourcePage.request.get(
        `${UI_BASE_URL}/api/skills`,
        {
          params: { forAgentId: agent.id },
        },
      );
      await expectOk(supported);
      expect((await supported.json()).data).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: skill.id })]),
      );

      const family = agentType === "agent" ? "/agents" : "/mcp/gateways";
      const section = agentType === "agent" ? "tools" : "settings";
      await resourcePage.goto(
        `${UI_BASE_URL}${family}/${agent.id}?section=${section}`,
        { waitUntil: "domcontentloaded" },
      );
      await expect(
        resourcePage.getByRole("heading", { name: new RegExp(agent.name) }),
      ).toBeVisible();
      if (agentType === "agent") {
        const viewSkills = resourcePage.getByRole("button", {
          name: /View (all.*skills|1 skill)/i,
        });
        await expect(viewSkills).toBeVisible();
        await viewSkills.click();
        const dialog = resourcePage.getByRole("dialog");
        await expect(
          dialog.getByText(skillName, { exact: true }),
        ).toBeVisible();
        await resourcePage.keyboard.press("Escape");
      }
      await expect(
        resourcePage.getByText("This agent type does not expose skills"),
      ).toHaveCount(0);
      await resourcePage.close();
    }

    const proxyPage = await page.context().newPage();
    proxyPage.on("response", trackSkillResponse);
    await proxyPage.goto(`${UI_BASE_URL}/llm/proxy`, {
      waitUntil: "domcontentloaded",
    });
    await expect(
      proxyPage.getByRole("heading", { name: "LLM Proxy", exact: true }),
    ).toBeVisible();
    await expect(
      proxyPage.getByText("This agent type does not expose skills"),
    ).toHaveCount(0);
    expect(failedSkillRequests).toEqual([]);
  } finally {
    for (const agentId of agentIds) {
      await expectOk(
        await page.request.delete(`${UI_BASE_URL}/api/agents/${agentId}`),
      );
    }
    await expectOk(
      await page.request.delete(`${UI_BASE_URL}/api/skills/${skill.id}`),
    );
  }
});

async function expectOk(response: APIResponse | Response): Promise<void> {
  expect(response.ok(), `${response.status()} ${await response.text()}`).toBe(
    true,
  );
}
