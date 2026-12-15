import { DreamerCard } from "./dreamer-ui";
import type { DreamerProposal } from "./dreamer.query";
import { proposalDiff } from "./dreamer.utils";

/** The proposal's change: the file it goes to, then its lines as a diff. */
export function ChangeDiff({ proposal }: { proposal: DreamerProposal }) {
  const { path, lines } = proposalDiff(proposal);
  return (
    <DreamerCard className="overflow-hidden">
      <div className="border-b px-4 py-2 font-mono text-xs">{path}</div>
      <pre className="overflow-x-auto py-2 font-mono text-xs leading-5">
        {lines.map((line, index) => (
          <div
            // oxlint-disable-next-line react/no-array-index-key -- diff lines are positional and never reorder
            key={index}
            className={
              line.kind === "add"
                ? "bg-green-50 px-4 text-green-900 dark:bg-green-950/40 dark:text-green-200"
                : "bg-red-50 px-4 text-red-900 dark:bg-red-950/40 dark:text-red-200"
            }
          >
            <span aria-hidden className="select-none pr-2">
              {line.kind === "add" ? "+" : "-"}
            </span>
            <span>{line.text}</span>
          </div>
        ))}
      </pre>
    </DreamerCard>
  );
}
