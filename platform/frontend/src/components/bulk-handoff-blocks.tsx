"use client";

import { useQueries } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { memberOwnedResourcesQuery } from "@/lib/member.query";
import { serviceAccountOwnedResourcesQuery } from "@/lib/service-account.query";

/** Above this many selected, the check is left to the server's per-item answer. */
const MAX_CHECKED = 50;

/**
 * Which of the selected users or service accounts the caller may not remove,
 * asked before the bulk confirmation is confirmed: the same answer the single
 * removal dialog shows under its New owner picker. `notice` is the warning to
 * put in the dialog, or null; `allBlocked` turns the confirm button off.
 */
export function useBulkHandoffBlocks(params: {
  kind: "member" | "serviceAccount";
  /** `id` is the user id of a member, or the id of a service account. */
  targets: readonly { id: string; name: string }[];
  /** Ask only while the confirmation is open. */
  enabled: boolean;
}) {
  const { kind, targets } = params;
  const checked =
    params.enabled && targets.length <= MAX_CHECKED ? targets : [];
  const results = useQueries({
    queries: checked.map((target) =>
      kind === "member"
        ? memberOwnedResourcesQuery(target.id)
        : serviceAccountOwnedResourcesQuery(target.id),
    ),
  });
  const blocked = checked.filter(
    (_, index) => results[index]?.data?.blockedReason,
  );
  const allBlocked = checked.length > 0 && blocked.length === checked.length;
  const noun = kind === "member" ? "user" : "service account";
  const verb = kind === "member" ? "remove" : "delete";
  const one = blocked.length === 1;
  const it = one && kind === "serviceAccount" ? "it" : "them";

  return {
    allBlocked,
    isChecking: results.some((result) => result.isPending),
    notice:
      blocked.length > 0 ? (
        <InlineNotice variant="warning" size="sm">
          <TriangleAlert />
          <span className="font-medium">
            You can't {verb}{" "}
            {blocked.length === 1
              ? `1 of these ${noun}s`
              : `${blocked.length} of these ${noun}s`}
          </span>
          <InlineNoticeText>
            {blocked.map((target) => target.name).join(", ")}{" "}
            {one ? "has" : "have"} things that move to a new owner, who gets
            full access to them. Only someone with the same access can {verb}{" "}
            {it}.{" "}
            {allBlocked
              ? "Ask an administrator."
              : `${one && kind === "serviceAccount" ? "It is" : "They are"} skipped; ask an administrator.`}
          </InlineNoticeText>
        </InlineNotice>
      ) : null,
  };
}
