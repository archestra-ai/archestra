/**
 * The caller's own Agent Runtime runs, as the sidebar and the search palette
 * list them. No React here: the server seed keys its reads with these.
 */
import {
  MY_AGENT_RUNS_PAGE_SIZE,
  myAgentRunsPageQuery,
} from "@archestra/shared/document-seed";

export { MY_AGENT_RUNS_PAGE_SIZE, myAgentRunsPageQuery };

export type MyAgentRunsOptions = { pinned?: boolean; search?: string };

/** One run, as its page and the sidebar's selected row read it. */
export function agentRunQueryKey(taskId: string | undefined) {
  return ["agent-runs", taskId] as const;
}

export function myAgentRunsQueryKey(options: MyAgentRunsOptions = {}) {
  return ["agent-runs", "mine", options] as const;
}

/** The sidebar's two run lists: recent and pinned. */
export const SIDEBAR_RECENT_RUNS: MyAgentRunsOptions = { pinned: false };
export const SIDEBAR_PINNED_RUNS: MyAgentRunsOptions = { pinned: true };
