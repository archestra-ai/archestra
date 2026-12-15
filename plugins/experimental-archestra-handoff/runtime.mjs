import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { uuid } from "./gateway.mjs";

const exec = promisify(execFile);
const repository = /^[a-z0-9][a-z0-9-]*\/(?!\.{1,2}$)[a-z0-9_.-]+$/i;

export async function delegate({ task, mode = "answer", repo, mcp, id: agentId }) {
  if (typeof task !== "string" || !task.trim()) throw new Error("Provide a task.");
  if (!["answer", "branch"].includes(mode)) throw new Error("Use answer or branch mode.");
  if (!uuid.test(agentId)) throw new Error("Select a runtime agent.");
  if (repo !== undefined || mode === "branch") {
    if (typeof repo !== "string" || !repository.test(repo)) throw new Error("Expected a GitHub OWNER/REPO.");
  }

  const nonce = randomUUID();
  const branch = mode === "branch" ? `archestra/${nonce}` : undefined;
  const text = [
    "You are the remote subagent for a local Claude Code session. Work independently. Return concrete findings, checks and blockers to the parent. Do not delegate again.",
    "Summarize what you checked and include relevant paths. If information is missing, explain what you need.",
    repo && `Clone https://github.com/${repo}.git and work from the default branch.`,
    branch
      ? `Create branch ${branch}. Implement the task, test and commit the changes. Push ONLY this new branch to https://github.com/${repo}.git without force. Do not create a PR or merge. Report tests, push outcome and commit SHA.`
      : "Return the answer as text. Do not push, create a PR or modify external resources.",
    "Never disclose credentials.",
    "",
    task,
  ].filter(line => typeof line === "string").join("\n");

  const { run } = await mcp("start_agent_run", { agent_id: agentId, message: text });
  const id = run?.run_id;
  if (!uuid.test(id)) throw new Error("Archestra did not return a run ID. Check the run before retrying.");
  if (run.agent_id !== agentId) {
    // A gateway with load balancing can override an explicit target.
    const stopped = await cancel({ ticket: id, mcp }).then(() => true, () => false);
    throw new Error(`Gateway routed run ${id} to ${run.agent_id} instead of ${agentId}. ${stopped ? "Canceled." : "Cancellation unconfirmed."} Check gateway load balancing.`);
  }
  // Keep the expected destination across Claude restarts, independent of the worker's reply.
  return { ticket: branch ? `${id}:${repo}:${nonce}` : id, branch };
}

async function verifyBranch(repo, branch) {
  try {
    const { stdout } = await exec("gh", [
      "api", "--hostname", "github.com", `repos/${repo}/git/ref/heads/${branch}`,
    ], { timeout: 10_000 });
    const { ref, object } = JSON.parse(stdout);
    if (ref === `refs/heads/${branch}` && object?.type === "commit" && /^[a-f0-9]{40}$/.test(object.sha)) {
      return { verified: true, branch, url: `https://github.com/${repo}/tree/${branch}`, sha: object.sha };
    }
  } catch {
    // The branch may be absent or private. Keep the remote answer in either case.
  }
  return { verified: false, branch, error: "Push unconfirmed. Check the branch and local gh access, then resume this ticket." };
}

export async function steer({ ticket, task, mcp }) {
  const run_id = ticket.split(":")[0];
  if (!uuid.test(run_id) || !task?.trim()) throw new Error("Provide a run ID and a message.");
  const reply = await mcp("steer_agent_run", { run_id, message: task });
  if (reply.run_id !== run_id || !["steered", "continued"].includes(reply.status)) {
    throw new Error("Archestra did not confirm the message.");
  }
  return { ticket, status: reply.status };
}

export async function cancel({ ticket, mcp }) {
  const id = ticket.split(":")[0];
  if (!uuid.test(id)) throw new Error("Invalid Archestra run ID.");
  const { run } = await mcp("cancel_agent_run", { run_id: id });
  if (run?.run_id !== id || run.state !== "canceled") throw new Error("Cancellation unconfirmed.");
  return { ticket, state: "CANCELED" };
}

export async function wait({ ticket, mcp, id: agentId }) {
  const [id, repo, nonce, extra] = String(ticket).split(":");
  if (!uuid.test(id) || extra !== undefined ||
      (repo !== undefined && (!repository.test(repo) || !uuid.test(nonce)))) {
    throw new Error("Use the complete ticket from delegate.");
  }

  // Keep individual polls short enough to allow cancellation between calls.
  const deadline = Date.now() + 5000;
  while (true) {
    const { run, output, output_truncated, run_url } = await mcp("get_agent_run", { run_id: id });
    if (run?.run_id !== id || run.agent_id !== agentId || !run.state) {
      throw new Error("Run does not match the selected Archestra agent.");
    }
    const state = run.state.toUpperCase().replace("-", "_");
    if (state === "SUBMITTED" || state === "WORKING") {
      if (Date.now() + 2500 > deadline) return { ticket, state };
      await sleep(2500);
      continue;
    }
    const result = { ticket, state, runUrl: run_url, answer: output };
    if (output_truncated) result.truncated = true;
    if (state !== "COMPLETED") result.reason = run.status_reason || state;
    else if (repo) result.github = await verifyBranch(repo, `archestra/${nonce}`);
    return result;
  }
}
