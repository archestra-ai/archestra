import type { ConnectPlan } from "@archestra/shared/connect";
import type {
  ConnectionSetup,
  ConnectionSetupClientId,
} from "@/types/connection-setup";
import type { SetupScriptContext } from "../types";
import { buildAntigravityPlan } from "./antigravity";
import { buildChatGptPlan } from "./chatgpt";
import { buildClaudeCodePlan } from "./claude-code";
import { buildClaudeDesktopPlan } from "./claude-desktop";
import { buildCodexPlan } from "./codex";

/**
 * Plans for `archestra connect`: what a redeemed batch ticket returns in
 * place of a setup script. An app without a builder here is set up from the
 * Connect page only; `archestra` refuses it by name.
 */

/** What a builder gets: the setup as today's script renders it, and the plan's fixed fields. */
export interface ConnectPlanInput {
  /** The claimed setup row. */
  setup: ConnectionSetup;
  /** The context today's script is rendered from, re-validated, with the skills section minted. */
  context: SetupScriptContext;
  /**
   * Set when the setup belongs to a CLI grant: the app gets short-lived
   * credentials from the program's helpers, not stored keys. `appVersion` is
   * the app's version as the program found it, or null.
   */
  grant: { appVersion: string | null } | null;
  /** The fields every plan carries, filled in by the redemption. */
  plan: Pick<
    ConnectPlan,
    | "format"
    | "clientId"
    | "setupId"
    | "revision"
    | "baseUrl"
    | "deploymentId"
    | "revokeToken"
  >;
}

export type ConnectPlanBuilder = (input: ConnectPlanInput) => ConnectPlan;

/**
 * The apps `archestra connect` can set up from the terminal. Bump the app's
 * `CONNECTION_SETUP_REVISION` when its builder changes what a connected
 * computer should apply.
 */
export const CONNECT_PLAN_BUILDERS: Partial<
  Record<ConnectionSetupClientId, ConnectPlanBuilder>
> = {
  "claude-code": buildClaudeCodePlan,
  codex: buildCodexPlan,
  chatgpt: buildChatGptPlan,
  "claude-desktop": buildClaudeDesktopPlan,
  antigravity: buildAntigravityPlan,
};
