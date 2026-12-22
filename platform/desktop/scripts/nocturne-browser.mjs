// The browser half of verify-nocturne-local.sh: drives the local app that
// `archestra nocturne serve` serves, with the Chromium that Playwright
// installed, or its WebKit with NOCTURNE_BROWSER=webkit (the engine of the
// app's window on macOS). Not a test of its own; the shell script starts the
// server and reads the exit code.
//
//   node nocturne-browser.mjs fake <launch-url> <out-dir> <home>
//   node nocturne-browser.mjs real <launch-url> <out-dir>
//
// fake: the scripted model over the synthetic home; every page, every
//       action of the plan's step 3. Exits 1 with the failures listed.
// real: one run over the person's real sessions with the key and models of
//       ARCHESTRA_NOCTURNE_VERIFY_KEY_FILE and ARCHESTRA_NOCTURNE_VERIFY_MODELS.
//       Stops the run past $2. Applies nothing. Its screenshots show no
//       session content. The key is typed into the page and never printed.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(
  path.resolve(import.meta.dirname, "../../e2e-tests/package.json"),
);
const playwright = require("@playwright/test");
const engine = process.env.NOCTURNE_BROWSER ?? "chromium";
if (!["chromium", "webkit"].includes(engine)) {
  console.error(`NOCTURNE_BROWSER is chromium or webkit, not ${engine}`);
  process.exit(2);
}

const [mode, launchUrl, outDir, home] = process.argv.slice(2);
if (!["fake", "real"].includes(mode) || !launchUrl || !outDir) {
  console.error("usage: nocturne-browser.mjs fake|real <launch-url> <out-dir> [home]");
  process.exit(2);
}
const origin = new URL(launchUrl).origin;
const failures = [];
const notes = [];
const fail = (what) => {
  failures.push(what);
  console.log(`FAIL ${what}`);
};
const ok = (what) => console.log(`ok   ${what}`);
const check = async (what, fn) => {
  try {
    await fn();
    ok(what);
  } catch (error) {
    fail(`${what}: ${String(error?.message ?? error).split("\n")[0]}`);
  }
};

const browser = await playwright[engine].launch();
/** Console errors and failed requests of the signed-in pages. */
const problems = [];

async function signedInContext(options = {}) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    ...options,
  });
  context.on("page", watch);
  return context;
}

function watch(page) {
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    // Chrome's line for a response the listener below judges, or skips.
    if (message.text().startsWith("Failed to load resource: the server responded with a status")) return;
    problems.push(`console: ${message.text()} (on ${new URL(page.url()).pathname}${new URL(page.url()).search})`);
  });
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
  page.on("requestfailed", (request) => {
    // A request the page cancels as it navigates is not a failure
    // (Chromium and WebKit name it each their own way).
    const why = request.failure()?.errorText ?? "";
    if (why === "net::ERR_ABORTED" || /cancel/i.test(why)) return;
    problems.push(`request failed: ${request.method()} ${request.url()}`);
  });
  page.on("response", (response) => {
    // This script's own checks, such as a deleted record answering 404.
    if (response.request().headers()["x-verify-check"]) return;
    if (response.status() >= 400) {
      problems.push(`HTTP ${response.status()}: ${response.request().method()} ${new URL(response.url()).pathname}`);
    }
  });
}

/** The session token the page keeps, for the API calls of this script. */
async function api(page, method, pathname, body) {
  return page.evaluate(
    async ({ method, pathname, body }) => {
      const token = Object.keys(sessionStorage)
        .map((key) => sessionStorage.getItem(key))
        .find((value) => value && /^[0-9a-f]{32,}$/.test(value));
      const response = await fetch(pathname, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "X-Verify-Check": "1",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    },
    { method, pathname, body },
  );
}

async function signIn(context) {
  const page = await context.newPage();
  await page.goto(launchUrl);
  await page.getByRole("heading", { name: "Nocturne" }).waitFor();
  if (page.url().includes("launch=")) throw new Error("the launch token stays in the address bar");
  return page;
}

async function runToEnd(page, sessions, { stopPast } = {}) {
  await page.getByRole("button", { name: "Run" }).first().click();
  await page.getByRole("menuitem", { name: `Last ${sessions} sessions` }).click();
  await page.getByRole("button", { name: "Stop" }).waitFor();
  const deadline = Date.now() + (mode === "real" ? 45 : 3) * 60_000;
  for (;;) {
    const { body: runs } = await api(page, "GET", "/api/nocturne/runs");
    const run = runs[0];
    if (run.status !== "running" && run.status !== "queued") return run;
    if (stopPast !== undefined && (run.costUsd ?? 0) > stopPast) {
      await api(page, "POST", `/api/nocturne/runs/${run.id}/stop`);
      notes.push(`stopped the run at $${run.costUsd}: past $${stopPast}`);
    }
    if (Date.now() > deadline) {
      await api(page, "POST", `/api/nocturne/runs/${run.id}/stop`);
      throw new Error("the run did not end in time; stopped it");
    }
    await page.waitForTimeout(2000);
  }
}

async function shoot(page, name) {
  await page.waitForLoadState("networkidle");
  await page.screenshot({ path: path.join(outDir, `${name}.png`), fullPage: true });
}

/** The model selects: Miner, Run (the Curator) and Grouper. */
const MODEL_SELECTS = ["Miner model", "Grouper model", "Run model"];

/** Picks `id` in a model select: OpenRouter's entry, or the id as typed. */
async function pickModel(page, label, id) {
  const select = page.getByRole("combobox", { name: label });
  await select.click();
  // The popover of the select before may still be closing: the newest is this one's.
  await page.getByPlaceholder("Search OpenRouter's models…").last().fill(id);
  const option = page.getByRole("listbox", { name: label }).getByRole("option", { name: id, exact: true });
  if ((await option.count()) > 0) await option.first().click();
  else await page.keyboard.press("Enter");
  await page.waitForFunction(
    ({ label, id }) =>
      document.querySelector(`[role="combobox"][aria-label="${label}"]`)?.textContent?.trim() === id,
    { label, id },
  );
}

async function fillSettings(page, { key, models, repos, sessionsDir }) {
  await page.goto(`${origin}/nocturne?tab=settings`);
  const replace = page.getByRole("button", { name: "Replace" });
  await page.getByLabel("OpenRouter key").waitFor();
  if ((await replace.count()) > 0) await replace.click();
  await page.getByLabel("OpenRouter key").fill(key);
  for (const [index, label] of MODEL_SELECTS.entries()) await pickModel(page, label, models[index]);
  if (repos !== undefined) {
    for (const repo of repos) {
      await page.getByRole("button", { name: "Add folder" }).click();
      await page.getByLabel(/^Repository folder \d+$/).last().fill(repo);
    }
  }
  if (sessionsDir !== undefined) await page.getByLabel("Sessions folder").fill(sessionsDir);
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByText("Saved on this computer only.", { exact: true }).waitFor();
}

// ---------------------------------------------------------------------------

async function fake() {
  const context = await signedInContext();
  const main = await signIn(context).catch((error) => {
    fail(`the launch link signs in: ${error.message}`);
    return null;
  });
  if (!main) return;
  ok("the launch link signs in and leaves the address bar");

  await check("the same link in a second browser gets 401 and the signed-out page", async () => {
    const other = await browser.newContext();
    const second = await other.newPage();
    const statuses = [];
    second.on("response", (r) => {
      if (r.url().includes("/api/local/session")) statuses.push(r.status());
    });
    await second.goto(launchUrl);
    await second.getByText("This page is not signed in", { exact: false }).waitFor();
    if (!statuses.includes(401)) throw new Error(`session answers: ${statuses.join(",")}`);
    await second.screenshot({ path: path.join(outDir, "signed-out.png") });
    await other.close();
  });

  const fakeKey = "verify-example-key-0123456789";
  const models = ["example/miner-model", "example/grouper-model", "example/curator-model"];
  const repo = path.join(home, "code/nocturne-demo");
  const keyFile = path.join(home, ".archestra/local/nocturne/openrouter.key");
  await check("settings save, survive a reload and never show the key", async () => {
    const before = await api(main, "GET", "/api/nocturne/settings");
    if (before.body.hasKey !== false) throw new Error("a fresh home says a key is saved");
    if (existsSync(keyFile)) throw new Error("a fresh home has a key file");
    await fillSettings(main, { key: fakeKey, models, repos: [repo] });
    if ((statSync(keyFile).mode & 0o777) !== 0o600) throw new Error("the key file is not mode 0600");
    if (readFileSync(keyFile, "utf8").trim() !== fakeKey) throw new Error("the key file does not hold the key");
    await main.reload();
    await main.getByRole("combobox", { name: "Run model" }).waitFor();
    for (const [index, label] of MODEL_SELECTS.entries()) {
      const now = (await main.getByRole("combobox", { name: label }).textContent()).trim();
      if (now !== models[index]) throw new Error(`${label} is ${now}`);
    }
    if ((await main.getByLabel("Repository folder 1").inputValue()).trim() !== repo) {
      throw new Error("the repository folder is not kept");
    }
    if ((await main.getByLabel("OpenRouter key").inputValue()) !== "") throw new Error("the key field is filled");
    await main.getByText("Saved on this computer only.", { exact: true }).waitFor();
    if ((await main.content()).includes(fakeKey)) throw new Error("the page has the key");
    const { body } = await api(main, "GET", "/api/nocturne/settings");
    if (JSON.stringify(body).includes(fakeKey)) throw new Error("the API returns the key");
  });

  await check("a run reaches done", async () => {
    await main.goto(`${origin}/nocturne`);
    const run = await runToEnd(main, 20);
    if (run.status !== "done") throw new Error(`run ended ${run.status}: ${run.error}`);
    await main.getByText(/#1 · Done/).waitFor();
  });

  await check("the list says team proposals are view only here", async () => {
    await main.goto(`${origin}/nocturne`);
    await main.getByText("Team proposals can't be applied from here yet.").waitFor();
    await main.getByText("View only").first().waitFor();
    await main.getByRole("button", { name: "Apply", exact: true }).first().waitFor();
  });

  const { body: proposals } = await api(main, "GET", "/api/nocturne/proposals");
  const personal = proposals.find((p) => p.scope === "personal");
  const team = proposals.find((p) => p.scope === "team");

  await check("runs, insights, records and proposals lists, one of each opened, trajectories", async () => {
    await main.goto(`${origin}/nocturne`);
    await main.getByRole("link", { name: /CLAUDE\.md|AGENTS\.md/ }).first().waitFor({ timeout: 15000 }).catch(async () => {
      await main.getByRole("row").nth(1).waitFor();
    });
    await main.getByRole("row").nth(1).click();
    await main.waitForURL(/\/nocturne\/proposals\//);
    await main.goto(`${origin}/nocturne?tab=insights`);
    await main.getByRole("row").nth(1).click();
    await main.waitForURL(/\/nocturne\/insights\//);
    await main.goto(`${origin}/nocturne?tab=records`);
    await main.getByRole("row").nth(1).click();
    await main.waitForURL(/\/nocturne\/records\//);
    await main.goto(`${origin}/nocturne`);
    await main.getByRole("link", { name: "Trajectories" }).click();
    await main.waitForURL(/\/trajectories/);
    await main.getByText(/submit_proposal|turn/i).first().waitFor();
    const { body: runs } = await api(main, "GET", "/api/nocturne/runs");
    if (runs.length < 1) throw new Error("no runs");
  });

  await check("rate a proposal good, then bad with feedback", async () => {
    await main.goto(`${origin}/nocturne/proposals/${team.id}`);
    await main.getByRole("button", { name: "Good" }).click();
    await main.getByRole("button", { name: "Save" }).click();
    await main.waitForResponse((r) => r.url().endsWith("/api/nocturne/labels") && r.status() === 200);
    let { body } = await api(main, "GET", `/api/nocturne/proposals/${team.id}`);
    if (body.label?.label !== "good") throw new Error(`label is ${JSON.stringify(body.label)}`);
    await main.getByRole("button", { name: "Bad" }).click();
    await main.getByLabel("Feedback").fill("Too broad for this repository.");
    await main.getByRole("button", { name: "Save" }).click();
    await main.waitForResponse((r) => r.url().endsWith("/api/nocturne/labels") && r.status() === 200);
    ({ body } = await api(main, "GET", `/api/nocturne/proposals/${team.id}`));
    if (body.label?.label !== "bad") throw new Error(`label is ${JSON.stringify(body.label)}`);
  });

  await check("a repository proposal has no Apply", async () => {
    await main.goto(`${origin}/nocturne/proposals/${team.id}`);
    await main.getByText(/not applied from here/).waitFor();
    if ((await main.getByRole("button", { name: /Apply|pull request/ }).count()) > 0) {
      throw new Error("an Apply button is there");
    }
  });

  const claude = path.join(home, ".claude/CLAUDE.md");
  const before = readFileSync(claude, "utf8");
  const history = () =>
    execFileSync("git", ["-C", path.join(home, ".archestra/nocturne/history"), "log", "--format=%s"], {
      encoding: "utf8",
    });
  await check("apply a personal proposal: the file and the history commit", async () => {
    await main.goto(`${origin}/nocturne/proposals/${personal.id}`);
    await main.getByRole("button", { name: "Apply on my computer" }).click();
    await main.getByText(/Applied on/).waitFor();
    const after = readFileSync(claude, "utf8");
    if (after === before || !after.includes("DEMO_STRICT_MODE=1")) throw new Error("CLAUDE.md did not change");
    if (!history().includes("rule to ~/.claude/CLAUDE.md")) throw new Error("no history commit");
  });
  await check("undo: the file is back", async () => {
    await main.getByRole("button", { name: "Undo" }).click();
    await main.getByRole("button", { name: "Apply on my computer" }).waitFor();
    if (readFileSync(claude, "utf8") !== before) throw new Error("CLAUDE.md is not as before");
    if (!history().includes("Undo rule to ~/.claude/CLAUDE.md")) throw new Error("no undo commit");
  });

  // Screenshots before the record goes, so every page has one.
  const { body: insights } = await api(main, "GET", "/api/nocturne/insights");
  const { body: records } = await api(main, "GET", "/api/nocturne/records");
  const { body: runs } = await api(main, "GET", "/api/nocturne/runs");
  const pages = {
    proposals: "/nocturne",
    insights: "/nocturne?tab=insights",
    records: "/nocturne?tab=records",
    settings: "/nocturne?tab=settings",
    "proposal-personal": `/nocturne/proposals/${personal.id}`,
    "proposal-team": `/nocturne/proposals/${team.id}`,
    insight: `/nocturne/insights/${insights[0].id}`,
    record: `/nocturne/records/${records.data[0].id}`,
    trajectories: `/nocturne/runs/${runs[0].id}/trajectories`,
  };
  await check("a screenshot of every page, light and dark, 1440 and 390 wide", async () => {
    for (const colorScheme of ["light", "dark"]) {
      for (const width of [1440, 390]) {
        const shotContext = await signedInContext({
          colorScheme,
          viewport: { width, height: width === 390 ? 844 : 1000 },
        });
        const shot = await shotContext.newPage();
        // The session token of the signed-in tab: a new link is not needed.
        const token = await main.evaluate(() => JSON.stringify({ ...sessionStorage }));
        await shot.goto(`${origin}/nocturne?tab=settings`);
        await shot.evaluate((saved) => {
          for (const [key, value] of Object.entries(JSON.parse(saved))) sessionStorage.setItem(key, value);
        }, token);
        for (const [name, pathname] of Object.entries(pages)) {
          await shot.goto(`${origin}${pathname}`);
          await shot.getByRole("banner").waitFor();
          await shoot(shot, `${name}-${colorScheme}-${width}`);
        }
        await shotContext.close();
      }
    }
  });

  await check("delete a record", async () => {
    const id = records.data[0].id;
    await main.goto(`${origin}/nocturne/records/${id}`);
    await main.getByRole("button", { name: "Delete record" }).click();
    await main.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await main.waitForURL(/tab=records/);
    const { status } = await api(main, "GET", `/api/nocturne/records/${id}`);
    if (status !== 404) throw new Error(`the record answers ${status}`);
  });

  await check("stop a second run midway", async () => {
    await main.goto(`${origin}/nocturne`);
    await main.getByRole("button", { name: "Run" }).first().click();
    await main.getByRole("menuitem", { name: "Last 20 sessions" }).click();
    await main.getByRole("button", { name: "Stop" }).click();
    await main.getByText(/#2 · Failed: stopped/).waitFor();
    const { body } = await api(main, "GET", "/api/nocturne/runs");
    if (body[0].status !== "failed" || body[0].error !== "stopped") {
      throw new Error(`run 2 is ${body[0].status}: ${body[0].error}`);
    }
  });
  await shoot(main, "after-stop-light-1440");
  await context.close();
}

async function real() {
  const keyFile = process.env.ARCHESTRA_NOCTURNE_VERIFY_KEY_FILE;
  const models = (process.env.ARCHESTRA_NOCTURNE_VERIFY_MODELS ?? "").split(",").map((m) => m.trim());
  const sessionsDir = process.env.NOCTURNE_VERIFY_SESSIONS_DIR;
  if (!keyFile || models.length !== 3 || models.some((m) => !m)) {
    fail("ARCHESTRA_NOCTURNE_VERIFY_KEY_FILE or ARCHESTRA_NOCTURNE_VERIFY_MODELS is missing");
    return;
  }
  const context = await signedInContext();
  const main = await signIn(context);
  const key = readFileSync(keyFile, "utf8").trim();
  await check("settings with the key and three models", async () => {
    await fillSettings(main, { key, models, sessionsDir });
    if ((await main.content()).includes(key)) throw new Error("the page has the key");
  });
  await shoot(main, "real-settings");
  let run;
  await check("a run over the 5 newest sessions reaches done", async () => {
    await main.goto(`${origin}/nocturne`);
    run = await runToEnd(main, 5, { stopPast: 2 });
    if (run.status !== "done") throw new Error(`run ended ${run.status}: ${run.error}`);
  });
  if (run) {
    const { body: records } = await api(main, "GET", "/api/nocturne/records");
    const cost = run.costUsd;
    notes.push(
      `run #${run.seq}: ${run.status}, ${run.sessionsMined} sessions mined, ${run.callsDone} calls, ${records.pagination?.total ?? 0} records, cost ${cost === null ? "unknown" : `$${cost.toFixed(4)}`}`,
    );
    await check("at least one record", async () => {
      if ((records.pagination?.total ?? 0) < 1) throw new Error("no record");
    });
    await check("the cost is shown and under $2", async () => {
      if (cost === null || cost === undefined) throw new Error("no cost");
      if (cost >= 2) throw new Error(`cost $${cost}`);
      await main.getByText(/\$\d+\.\d+/).first().waitFor();
    });
    // Only the run line of the header: no session content.
    await main
      .getByText(/#\d+ · (Done|Failed)/)
      .first()
      .screenshot({ path: path.join(outDir, "real-run-status.png") });
  }
  await context.close();
}

try {
  if (mode === "fake") await fake();
  else await real();
} catch (error) {
  fail(`unexpected: ${error.message}`);
} finally {
  await browser.close();
}
if (mode === "fake" && problems.length > 0) {
  fail(`console errors or failed requests:\n  ${problems.join("\n  ")}`);
}
writeFileSync(
  path.join(outDir, `browser-${mode}.json`),
  JSON.stringify({ failures, notes, problems }, null, 2),
);
for (const note of notes) console.log(`note ${note}`);
process.exit(failures.length > 0 ? 1 : 0);
