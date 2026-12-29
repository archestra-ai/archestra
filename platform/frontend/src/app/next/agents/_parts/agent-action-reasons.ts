import { formatPermissionConstraint } from "@/lib/auth/auth.utils";
import { notYoursToChange } from "@/lib/design/resource-lexicon";

/** What the reader holds on one agent, and what the agent is. */
export type AgentActionInput = {
  builtIn: boolean;
  agentType: string;
  scope: "personal" | "team" | "org";
  /** Why the agent changes only through code (IaC label), or undefined. */
  lockedReason?: string;
  canUpdate: boolean;
  canDelete: boolean;
  canRead: boolean;
  /** Agent create, for Clone: not a grant on this agent. */
  canCreate: boolean;
};

/** Why each action is refused; undefined where the reader may take it. */
export type AgentActionReasons = {
  /** The one sentence for "this is not yours to change". */
  refusal: string;
  canModify: boolean;
  clone?: string;
  export?: string;
  history?: string;
  delete?: string;
  restore?: string;
};

/**
 * The refusal reasons the old list rows and the old agent page give, in one
 * place: each action stays in its menu and says why it can't be taken.
 */
export function agentActionReasons(
  input: AgentActionInput,
): AgentActionReasons {
  const canModify = input.canUpdate && !input.lockedReason;
  const refusal =
    input.lockedReason ??
    (input.builtIn
      ? "Only an administrator can change a built-in agent"
      : notYoursToChange({ resource: "agent", scope: input.scope }));
  const read = formatPermissionConstraint({ agent: ["read"] });
  return {
    refusal,
    canModify,
    clone: input.builtIn
      ? "A built-in agent cannot be cloned"
      : input.canCreate
        ? undefined
        : formatPermissionConstraint({ agent: ["create"] }),
    export: input.builtIn
      ? "A built-in agent cannot be exported"
      : input.agentType !== "agent"
        ? "Only internal agents can be exported"
        : input.canRead
          ? undefined
          : read,
    history: input.canRead ? undefined : read,
    delete:
      input.canDelete && canModify && !input.builtIn
        ? undefined
        : (input.lockedReason ??
          (input.builtIn
            ? "A built-in agent cannot be deleted"
            : canModify
              ? formatPermissionConstraint({ agent: ["delete"] })
              : refusal)),
    restore: !input.canDelete
      ? formatPermissionConstraint({ agent: ["delete"] })
      : canModify
        ? undefined
        : refusal,
  };
}
