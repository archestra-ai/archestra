"use client";

import Link from "@/components/link";
import { PageBackLink } from "@/components/page-back-link";
import {
  FACTS_UNDER_BACK_LINK,
  Fact,
  FactList,
  HeaderFact,
  SourceChips,
} from "./dreamer-ui";
import type { DreamerRun, DreamerScope } from "./dreamer.query";
import {
  formatDay,
  SCOPE_LABELS,
  ofLabel,
  shortSha,
  trajectoriesHref,
} from "./dreamer.utils";
import { ItemStepper } from "./item-stepper";

/**
 * The PageLayout header of a rated item's page, the same for a proposal and
 * an insight: the back arrow on the Type row, then People, Repos, Run and
 * Sessions, and the previous/next buttons on the right.
 */
export function itemHeader(params: {
  /** What the item is, after its scope: "rule", "insight". */
  kind: string;
  scope: DreamerScope;
  people: string[];
  repos: string[];
  run: DreamerRun | undefined;
  /** What the run did to this item, for the Run hint. */
  runHint: string;
  /** A dreamer admin gets a link to the run's curator trajectories. */
  admin: boolean;
  /** The item's one canonical repo; a team item's trajectories open on its scope. */
  repo: string | null;
  /** The sessions it comes from; null where only its pieces are counted. */
  sessions: number | null;
  /** The pieces (session records) it comes from. */
  pieces: number;
  /** The pieces the run went through; null when not known. */
  corpusPieces: number | null;
  /** The list the item was opened from, for previous/next. */
  ids: string[];
  currentId: string;
  basePath: string;
}) {
  const { run } = params;
  return {
    title: (
      <HeaderFact
        label="Type"
        hint="Team: enough people back it for a change to a repository. Personal: for one person's own setup."
      >
        {SCOPE_LABELS[params.scope]} {params.kind}
      </HeaderFact>
    ),
    description: (
      <div className={FACTS_UNDER_BACK_LINK}>
        <FactList>
          <Fact
            label="People"
            hint="The people whose sessions it comes from. A dreamer admin sees other people as Person and a code."
          >
            <SourceChips people={params.people} repos={[]} />
          </Fact>
          <Fact label="Repos" hint="The repos those sessions were in.">
            <SourceChips repos={params.repos} />
          </Fact>
          <Fact label="Run" hint={params.runHint}>
            <span className="flex flex-wrap items-baseline gap-x-2">
              <span>
                {run
                  ? `#${run.seq} · ${formatDay(run.startedAt)} · ${shortSha(run.pipelineVersion)}`
                  : "—"}
              </span>
              {run && params.admin && (
                <Link
                  href={trajectoriesHref(
                    run.id,
                    // A team item's repo is curated as the scope `repo:<repo>`;
                    // a personal item's scope is its owner's, so no scope.
                    params.scope === "team" && params.repo
                      ? `repo:${params.repo}`
                      : undefined,
                  )}
                  className="text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground"
                >
                  Trajectory
                </Link>
              )}
            </span>
          </Fact>
          {params.sessions === null ? null : (
            <Fact
              label="Sessions"
              hint="The sessions it comes from. A session cut at its compactions is one session of several pieces."
            >
              {params.sessions}
            </Fact>
          )}
          <Fact
            label="Pieces"
            hint={
              params.corpusPieces === null
                ? `It comes from ${params.pieces} pieces: session records, one per stretch of a session between compactions.`
                : `It comes from ${params.pieces} of the ${params.corpusPieces} pieces the run looked at: session records, one per stretch of a session between compactions.`
            }
          >
            {ofLabel(params.pieces, params.corpusPieces)}
          </Fact>
        </FactList>
      </div>
    ),
    backLink: <PageBackLink href="/dreamer">Back to Nocturne</PageBackLink>,
    actionButton: (
      <ItemStepper
        ids={params.ids}
        currentId={params.currentId}
        basePath={params.basePath}
      />
    ),
  };
}
