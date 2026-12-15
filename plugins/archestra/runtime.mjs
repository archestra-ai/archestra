import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { uuid } from "./gateway.mjs";

const exec = promisify(execFile);
const repository = /^[a-z0-9][a-z0-9-]*\/(?!\.{1,2}$)[a-z0-9_.-]+$/i;

async function rpc(method, params) {
  const { ARCHESTRA_A2A_URL: endpoint, ARCHESTRA_A2A_TOKEN: token } = process.env;
  if (!endpoint || !token) {
    throw new Error("Set ARCHESTRA_A2A_URL and ARCHESTRA_A2A_TOKEN before starting Claude Code.");
  }
  const url = new URL(endpoint);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!local && url.protocol !== "https:") || !/^https?:$/.test(url.protocol)
      || !/\/v2\/a2a\/[^/]+$/.test(url.pathname) || url.username || url.password || url.search || url.hash) {
    throw new Error("Use the agent's HTTPS /v2/a2a/<agentId> endpoint. HTTP is allowed on localhost.");
  }

  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "A2A-Version": "1.0",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Archestra ${method} returned HTTP ${response.status}`);
  const { error, result } = await response.json();
  if (error) throw new Error(`Archestra ${method} failed: ${error.message}`);
  return result;
}

export async function delegate({ task, mode = "answer", repo, contextId, instructions, mcp, id: agentId }) {
  if (typeof task !== "string" || !task.trim()) throw new Error("Provide a task.");
  if (!["answer", "branch"].includes(mode)) throw new Error("Use answer or branch mode.");
  if (contextId && !uuid.test(contextId)) throw new Error("Invalid Archestra context.");
  if (repo !== undefined || mode === "branch") {
    if (typeof repo !== "string" || !repository.test(repo)) throw new Error("Expected a GitHub OWNER/REPO.");
  }

  const messageId = randomUUID();
  const branch = mode === "branch" ? `archestra/${messageId}` : undefined;
  const text = [
    "You are the remote subagent for a local Claude Code session. Work independently. Return concrete findings, checks and blockers to the parent. Do not delegate again.",
    instructions,
    repo && `Clone https://github.com/${repo}.git and work from the default branch.`,
    branch
      ? `Create branch ${branch}. Implement the task, test and commit the changes. Push ONLY this new branch to https://github.com/${repo}.git without force. Do not create a PR or merge. Report tests, push outcome and commit SHA.`
      : "Return the answer as text. Do not push, create a PR or modify external resources.",
    "Never disclose credentials.",
    "",
    task,
  ].filter(line => typeof line === "string").join("\n");

  if (mcp && contextId) {
    await steer({ mcp, ticket: contextId, task: text });
    return { ticket: contextId, contextId };
  }
  const result = mcp
    ? await mcp("start_agent_run", { agent_id: agentId, message: text })
    : await rpc("SendMessage", {
        message: { messageId, contextId, role: "ROLE_USER", parts: [{ text }] },
        configuration: { returnImmediately: true },
      });
  const id = mcp ? result.run?.run_id : result?.task?.id;
  if (!uuid.test(id)) throw new Error("Archestra did not return a task ID. Check the run before retrying.");
  if (mcp && result.run.agent_id !== agentId) {
    // A gateway with load balancing can override an explicit target.
    const stopped = await cancel({ ticket: id, mcp }).then(() => true, () => false);
    throw new Error(`Gateway routed run ${id} to ${result.run.agent_id} instead of ${agentId}. ${stopped ? "Canceled." : "Cancellation unconfirmed."} Check gateway load balancing.`);
  }
  // Keep the expected destination across Claude restarts, independent of the worker's reply.
  return { ticket: branch ? `${id}:${repo}:${messageId}` : id, branch, contextId: mcp ? id : result.task.contextId };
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
  if (!uuid.test(id)) throw new Error("Invalid Archestra task ID.");
  if (mcp) {
    const { run } = await mcp("cancel_agent_run", { run_id: id });
    if (run?.run_id !== id || run.state !== "canceled") throw new Error("Cancellation unconfirmed.");
  } else {
    const task = await rpc("CancelTask", { id });
    if (task?.status?.state !== "TASK_STATE_CANCELED") throw new Error("Cancellation unconfirmed.");
  }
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
    if (mcp) {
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
      const result = { ticket, state, contextId: id, runUrl: run_url, answer: output };
      if (output_truncated) result.truncated = true;
      if (state !== "COMPLETED") result.reason = run.status_reason || state;
      else if (repo) result.github = await verifyBranch(repo, `archestra/${nonce}`);
      return result;
    }
    const task = await rpc("GetTask", { id, historyLength: 0 });
    if (task?.id !== id || !task.status?.state) throw new Error("Unexpected Archestra task response.");
    const state = task.status.state.replace(/^TASK_STATE_/, "");
    if (state === "SUBMITTED" || state === "WORKING") {
      if (Date.now() + 2500 > deadline) return { ticket, state };
      await sleep(2500);
      continue;
    }

    const output = { ticket, state };
    if (task.contextId) output.contextId = task.contextId;
    if (state !== "COMPLETED") {
      output.reason = task.status.message?.parts?.map(part => part.text).join("\n") || state;
      output.approvals = task.metadata?.approvalRequests?.map(a => a.openappaReview?.text ?? a.toolName);
      return output;
    }
    const parts = task.artifacts?.find(a => a.name === "agent-response")?.parts ?? [];
    output.answer = parts.map(part => part.text).filter(Boolean).join("\n");
    output.files = parts.map(part => part.url).filter(Boolean);
    if (repo) output.github = await verifyBranch(repo, `archestra/${nonce}`);
    return output;
  }
}
