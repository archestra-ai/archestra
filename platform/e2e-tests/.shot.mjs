import { chromium } from "@playwright/test";
const [url, dir] = process.argv.slice(2);
const browser = await chromium.launch();
const CLIENTS = { appSignedIn: true, clients: [
  { clientId: "codex", name: "Codex", lastConnectedAt: "2026-12-17T09:00:00.000Z", deviceNames: ["Marks-MacBook-Pro"], lastSeenAt: "2026-12-17T12:30:00.000Z", parts: [ { part: "tools", label: "MCP gateway", state: "done" }, { part: "skills", label: "Skills", state: "done" }, { part: "proxy", label: "LLM proxy", state: "done" } ] },
  { clientId: "claude-code", name: "Claude Code", lastConnectedAt: "2026-12-17T09:00:00.000Z", deviceNames: ["Marks-MacBook-Pro"], lastSeenAt: null, signIn: { state: "needed", howTo: "Run /mcp in Claude Code and choose Authenticate." }, parts: [ { part: "tools", label: "MCP gateway", state: "done" }, { part: "skills", label: "Skills", state: "done" }, { part: "proxy", label: "LLM proxy", state: "done" } ] } ] };
const page = await browser.newPage({ viewport: { width: 1600, height: 760 }, colorScheme: "dark" });
const errors = []; page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
await page.route("**/api/connected-clients", (r) => r.fulfill({ json: CLIENTS }));
await page.goto(url, { waitUntil: "networkidle" });
await page.waitForTimeout(1200);
await page.screenshot({ path: `${dir}/in-page.png` });
await page.getByRole("button", { name: /MCP tools/ }).click(); await page.waitForTimeout(700);
await page.screenshot({ path: `${dir}/in-dialog.png` });
await page.getByRole("tab", { name: /Guardrails/ }).click(); await page.waitForTimeout(400);
await page.screenshot({ path: `${dir}/in-dialog-guardrails.png` });
console.log(JSON.stringify(errors));
await browser.close();
