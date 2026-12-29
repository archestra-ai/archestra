import type { NocturneScope } from "@archestra/shared/nocturne";
import Link from "@/components/link";
import type { NocturneRun } from "./nocturne.query";
import { runLabel, trajectoriesHref } from "./nocturne.utils";

/**
 * The run an item is of, and for a nocturne admin a link to its curator
 * trajectories.
 */
export function RunLink({
  run,
  admin,
  scope,
  repo,
}: {
  run: NocturneRun | undefined;
  admin: boolean;
  scope: NocturneScope;
  /** The item's one canonical repo. */
  repo: string | null;
}) {
  if (!run) return <span>—</span>;
  return (
    <span className="flex flex-wrap items-baseline gap-x-2">
      <span>{runLabel(run)}</span>
      {admin ? (
        <Link
          href={trajectoriesHref(
            run.id,
            // A team item's repo is curated as the scope `repo:<repo>`; a
            // personal item's scope is its owner's, so no scope.
            scope === "team" && repo ? `repo:${repo}` : undefined,
          )}
          className="text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground"
        >
          Trajectory
        </Link>
      ) : null}
    </span>
  );
}
