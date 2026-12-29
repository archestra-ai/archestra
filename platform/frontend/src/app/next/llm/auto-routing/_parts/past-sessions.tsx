"use client";

import { AUTO_ROUTING_BACKFILL_MAX_COST_USD } from "@archestra/shared";
import { Loader2, Square } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Dialog } from "@/components/kit/dialog";
import { Field, Input } from "@/components/kit/field";
import { Notice } from "@/components/kit/notice";
import { Section } from "@/components/kit/section";
import { Spinner } from "@/components/kit/skeleton";
import {
  Table,
  TableBody,
  TableCard,
  TableHeader,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import Link from "@/components/link";
import {
  type AutoRoutingBackfillState,
  useAutoRoutingBackfill,
  useCancelAutoRoutingBackfill,
  useScanAutoRoutingBackfill,
  useScoreAutoRoutingBackfill,
} from "@/lib/auto-routing.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { formatDate } from "@/lib/utils/date-time";
import { formatCurrency } from "@/lib/utils/format-currency";
import { cn } from "@/lib/utils/tailwind";
import {
  type Backfill,
  clientRows,
  count,
  describeHistoryRow,
  type HistoryRow,
  isScanStale,
  type ScoreOffer,
} from "./past-sessions-words";

/**
 * Where every scorer-blocked state points: the session scorer has no acting
 * user, so only an organization-wide Jev key reaches it.
 */
export const ADD_JEV_KEY_HREF =
  "/next/llm/model-providers?create=jev&access=organization";

/**
 * Past sessions from the interaction log the plan can learn from: one action
 * (score, stop, scan again, or the Jev key it needs) and what scanning and
 * scoring did so far. The organization has one pool of them, shared by every
 * router that reads it.
 */
export function PastSessionsSection({
  routingEnabled,
  canUpdate,
  onScore,
}: {
  routingEnabled: boolean;
  canUpdate: boolean;
  onScore: () => void;
}) {
  const { data } = useAutoRoutingBackfill();
  if (!data) {
    return (
      <Section title="Past sessions">
        <Card className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner />
          <span>Loading past sessions…</span>
        </Card>
      </Section>
    );
  }
  const { backfill, scoreOffer, history, payer } = data;
  return (
    <Section
      title="Past sessions"
      description="Every router that learns from past sessions shares them."
      aside={
        <div className="ml-auto">
          {canUpdate ? (
            <PastSessionsAction
              backfill={backfill}
              scoreOffer={scoreOffer}
              payer={payer}
              onScore={onScore}
            />
          ) : (
            payer === "no_jev_key" && scoreOffer && <AddJevKeyButton />
          )}
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        {scoreOffer?.rescore && backfill?.status !== "running" && (
          <Notice tone="warning" title="Past sessions need scoring again">
            The decision model changed, so their earlier scores no longer count.
          </Notice>
        )}
        {routingEnabled && backfill?.fitBlockedReason && (
          <Notice tone="warning" title="No plan is fitted on past sessions">
            {backfill.fitBlockedReason}
          </Notice>
        )}
        <PastSessionsHistory history={history} />
      </div>
    </Section>
  );
}

/**
 * Score past sessions in one dialog: opening it scans the interaction log
 * when the last count is stale (it is free), then shows what it found and
 * offers to score it at an estimated cost under a spending limit. Owned by
 * the page, so it outlives whatever opened it.
 */
export function ScorePastSessionsDialog({
  open,
  onOpenChange,
  routerName,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  routerName: string;
}) {
  if (!open) return null;
  return (
    <ScoreDialogBody
      routerName={routerName}
      onClose={() => onOpenChange(false)}
    />
  );
}

/**
 * "Score past sessions" on the cold-start notice: shown while there are some
 * left to score, no job runs, and a Jev key pays.
 */
export function ScoreOfferAction({ onScore }: { onScore: () => void }) {
  const { data } = useAutoRoutingBackfill();
  const offer = data?.scoreOffer;
  if (
    !offer ||
    offer.remaining === 0 ||
    data.backfill?.status === "running" ||
    data.payer !== "ready"
  ) {
    return null;
  }
  return (
    <Button type="button" size="sm" onClick={onScore}>
      Score past sessions
    </Button>
  );
}

/** The link every scorer-blocked state shows, as a button. */
export function AddJevKeyButton() {
  return (
    <Button size="sm" asChild>
      <Link href={ADD_JEV_KEY_HREF}>Add an organization-wide Jev key</Link>
    </Button>
  );
}

// ===== Internal =====

/**
 * The section's one action, in the same place whatever the state: Stop while
 * a job runs, the Jev key when none pays, Scan again when there is nothing to
 * score on a fresh count, otherwise Score.
 */
function PastSessionsAction({
  backfill,
  scoreOffer,
  payer,
  onScore,
}: {
  backfill: Backfill | null;
  scoreOffer: ScoreOffer | null;
  payer: AutoRoutingBackfillState["payer"];
  onScore: () => void;
}) {
  const cancel = useCancelAutoRoutingBackfill();
  const scan = useScanAutoRoutingBackfill();
  if (backfill?.status === "running") {
    return (
      <Button
        type="button"
        size="sm"
        disabled={cancel.isPending}
        onClick={() => cancel.mutate(backfill)}
      >
        {cancel.isPending ? <Loader2 className="animate-spin" /> : <Square />}
        <span>{cancel.isPending ? "Stopping…" : "Stop"}</span>
      </Button>
    );
  }
  if (payer === "no_jev_key") return <AddJevKeyButton />;
  if (!scoreOffer && backfill !== null && !isScanStale(backfill)) {
    return (
      <Button
        type="button"
        size="sm"
        disabled={scan.isPending}
        onClick={() => scan.mutate(backfill.id)}
      >
        Scan again (free)
      </Button>
    );
  }
  return (
    <Button type="button" size="sm" variant="primary" onClick={onScore}>
      Score
    </Button>
  );
}

/**
 * Columns leave as the card narrows: the session count first, then the date,
 * which then moves under what happened.
 */
const COLUMN = {
  when: "hidden @md:table-cell",
  sessions: "hidden @lg:table-cell",
};

/** What scanning and scoring did, newest first; a running job's row updates as it goes. */
function PastSessionsHistory({ history }: { history: HistoryRow[] }) {
  if (history.length === 0) {
    return (
      <Card className="text-sm text-muted-foreground">
        No past sessions counted yet.
      </Card>
    );
  }
  return (
    <TableCard>
      <Table aria-label="Past sessions history">
        <TableHeader>
          <Th className={cn("w-[120px]", COLUMN.when)}>When</Th>
          <Th>What happened</Th>
          <Th align="end" className={cn("w-[112px]", COLUMN.sessions)}>
            Sessions
          </Th>
          <Th align="end" className="w-[136px]">
            Cost
          </Th>
        </TableHeader>
        <TableBody>
          {history.map((row) => {
            const described = describeHistoryRow(row);
            const when = formatDate({
              date: row.createdAt,
              dateFormat: "MMM d, HH:mm",
            });
            return (
              <Tr key={row.id}>
                <Td
                  className={cn(
                    "whitespace-nowrap text-muted-foreground tabular-nums",
                    COLUMN.when,
                  )}
                >
                  {when}
                </Td>
                <Td className="py-2">
                  <div className="flex min-w-0 items-center gap-2 font-medium text-strong">
                    {described.running && <Spinner />}
                    <span className="min-w-0">{described.what}</span>
                  </div>
                  {described.detail && (
                    <div
                      className={cn(
                        "text-xs",
                        described.failed
                          ? "text-destructive"
                          : "text-muted-foreground",
                      )}
                    >
                      {described.detail}
                    </div>
                  )}
                  <div className="text-xs whitespace-nowrap text-muted-foreground tabular-nums @md:hidden">
                    {when}
                  </div>
                </Td>
                <Td align="end" className={COLUMN.sessions}>
                  {described.sessions}
                </Td>
                <Td align="end" className="whitespace-nowrap">
                  {described.cost}
                </Td>
              </Tr>
            );
          })}
        </TableBody>
      </Table>
    </TableCard>
  );
}

/**
 * The one scoring dialog. It moves from scanning, to what the scan found, to
 * the form that starts scoring, without closing in between.
 */
function ScoreDialogBody({
  routerName,
  onClose,
}: {
  routerName: string;
  onClose: () => void;
}) {
  const { data } = useAutoRoutingBackfill();
  const payer = data?.payer;
  const scan = useScanAutoRoutingBackfill();
  const score = useScoreAutoRoutingBackfill();
  // A ref, not state: Strict Mode runs the effect twice before a state update lands.
  const scanRequested = useRef(false);
  const backfill = data?.backfill ?? null;
  const scoreOffer = data?.scoreOffer ?? null;
  const stale =
    data !== undefined &&
    backfill?.status !== "running" &&
    (backfill === null || isScanStale(backfill));

  const latestBackfillId = backfill?.id ?? null;
  useEffect(() => {
    if (stale && !scanRequested.current) {
      scanRequested.current = true;
      scan.mutate(latestBackfillId);
    }
  }, [stale, scan, latestBackfillId]);

  const scanning =
    data === undefined ||
    scan.isPending ||
    (stale && !scan.isError) ||
    (backfill?.status === "running" && backfill.phase === "scan");
  const offer =
    scoreOffer &&
    !scanning &&
    backfill?.status !== "running" &&
    payer === "ready"
      ? scoreOffer
      : null;

  // The spending limit, typed or suggested; a new offer (a refused one
  // replaced) starts it over.
  const offerKey = offer
    ? `${offer.backfillId}:${offer.scorerVersionId}`
    : null;
  const [limit, setLimit] = useState<{ key: string | null; text: string }>({
    key: offerKey,
    text: offer?.suggestedMaxCostUsd.toFixed(2) ?? "",
  });
  if (limit.key !== offerKey) {
    setLimit({
      key: offerKey,
      text: offer?.suggestedMaxCostUsd.toFixed(2) ?? "",
    });
  }
  const maxCostUsd = Number(limit.text);
  const limitError =
    !limit.text.trim() || !Number.isFinite(maxCostUsd) || maxCostUsd <= 0
      ? "Enter a positive amount."
      : maxCostUsd > AUTO_ROUTING_BACKFILL_MAX_COST_USD
        ? `At most ${formatCurrency(AUTO_ROUTING_BACKFILL_MAX_COST_USD)}.`
        : null;
  const verb = offer?.rescore ? "Re-score" : "Score";
  const submit = () => {
    if (!offer || limitError !== null || score.isPending) return;
    score.mutate(
      {
        backfillId: offer.backfillId,
        scorerVersionId: offer.scorerVersionId,
        maxSessions: offer.sessions,
        maxCostUsd,
      },
      // A refused offer is stale: the dialog stays and offers the current one.
      { onSuccess: onClose },
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={offer ? `${verb} past sessions?` : "Score past sessions"}
      description={
        offer ? (
          <>
            <span className="font-mono">{routerName}</span> splits sessions
            across the fast, normal and smart models by how hard they are.
            Scoring sends the opening prompt of each past session to Jev, which
            rates it, so the plan can learn from your organization&apos;s real
            traffic.
          </>
        ) : undefined
      }
      size="lg"
      onSubmit={offer ? submit : undefined}
      footer={
        offer ? (
          <>
            <Button type="button" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={limitError !== null || score.isPending}
            >
              {score.isPending && <Loader2 className="animate-spin" />}
              <span>
                {verb} {count(offer.remaining)} sessions
              </span>
            </Button>
          </>
        ) : (
          <Button type="button" onClick={onClose}>
            Close
          </Button>
        )
      }
    >
      <div className="flex flex-col gap-4 text-sm">
        {offer ? (
          <ScoreForm
            offer={offer}
            pastSessionsNeeded={data?.pastSessionsNeeded ?? 0}
            limit={limit.text}
            limitError={limitError}
            onLimitChange={(text) => setLimit({ key: offerKey, text })}
            details={
              backfill?.id === offer.backfillId && (
                <ScanFindings backfill={backfill} />
              )
            }
          />
        ) : scanning ? (
          <p className="flex items-center gap-2 text-muted-foreground">
            <Spinner />
            <span>Looking for past sessions in the interaction log…</span>
          </p>
        ) : backfill?.status === "running" ? (
          <p>Scoring is already running. Follow it on the page.</p>
        ) : (
          <>
            {backfill && <ScanFindings backfill={backfill} />}
            {scoreOffer && payer === "no_jev_key" ? (
              <div>
                <AddJevKeyButton />
              </div>
            ) : (
              <p>
                {backfill && backfill.eligibleSessions > 0
                  ? "Every past session the plan can use is already scored."
                  : "No past sessions the plan can learn from."}
              </p>
            )}
            {backfill?.error && (
              <Notice tone={backfill.status === "failed" ? "error" : "info"}>
                {backfill.error}
              </Notice>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}

/** What the scan found: its window and the sessions per client. */
function ScanFindings({ backfill }: { backfill: Backfill }) {
  return (
    <div className="flex flex-col gap-3 text-sm">
      <p className="tabular-nums">
        {count(backfill.eligibleSessions)} past sessions found,{" "}
        {formatDate({ date: backfill.windowStart, dateFormat: "MMM d" })} to{" "}
        {formatDate({ date: backfill.cutoff, dateFormat: "MMM d, yyyy" })}
      </p>
      <ClientBreakdown breakdown={backfill.breakdown} />
    </div>
  );
}

/** Sessions per client, largest first, each with a bar against the largest. */
function ClientBreakdown({ breakdown }: { breakdown: Backfill["breakdown"] }) {
  const appName = useAppName();
  const rows = clientRows(breakdown, appName);
  if (rows.length === 0) return null;
  const largest = Math.max(...rows.map(([, sessions]) => sessions));
  return (
    <ul aria-label="Sessions by client" className="flex flex-col gap-2">
      {rows.map(([label, sessions]) => (
        <li
          key={label}
          className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 sm:grid-cols-[160px_64px_minmax(0,1fr)]"
        >
          <span className="truncate">{label}</span>
          <span className="text-right tabular-nums">{count(sessions)}</span>
          <span
            aria-hidden
            className="col-span-2 block h-2 overflow-hidden rounded-full bg-muted sm:col-span-1"
          >
            <span
              className="block h-full rounded-full bg-muted-foreground"
              style={{ width: `${(sessions / largest) * 100}%` }}
            />
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The figures of an offer to score, and the spending limit to score under. */
function ScoreForm({
  offer,
  pastSessionsNeeded,
  limit,
  limitError,
  onLimitChange,
  details,
}: {
  offer: ScoreOffer;
  /** Past sessions it takes before they start a router sooner than its own would. */
  pastSessionsNeeded: number;
  limit: string;
  limitError: string | null;
  onLimitChange: (text: string) => void;
  /** Shown above the figures: what the scan found, when the dialog also scanned. */
  details: ReactNode;
}) {
  return (
    <>
      {details}
      {offer.usableSessions < pastSessionsNeeded && (
        <Notice tone="info" title="This will not start routers sooner">
          Past sessions count toward a router&apos;s first plan from{" "}
          {count(pastSessionsNeeded)} scored ones, and this sample can yield at
          most {count(offer.usableSessions)}. With fewer, a router starts on its
          own sessions alone.
        </Notice>
      )}
      {offer.rescore && (
        <p className="text-muted-foreground">
          The session scorer changed since these sessions were scored, so their
          old scores no longer count.
        </p>
      )}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
        <dt className="text-muted-foreground">Sessions</dt>
        <dd>
          {count(offer.remaining)}, from{" "}
          {formatDate({ date: offer.windowStart, dateFormat: "MMM d, yyyy" })}{" "}
          to {formatDate({ date: offer.cutoff, dateFormat: "MMM d, yyyy" })}
        </dd>
        <dt className="text-muted-foreground">Estimated cost</dt>
        <dd>About {formatCurrency(offer.estimatedCostUsd)}</dd>
      </dl>
      <Field
        label="Spending limit"
        hint="Scoring runs in the background and stops at the limit. When it finishes, the next plan is fitted on the scores. Chats keep running meanwhile."
        error={limitError}
      >
        <Input
          type="number"
          inputMode="decimal"
          min={0}
          max={AUTO_ROUTING_BACKFILL_MAX_COST_USD}
          step="0.01"
          prefix="$"
          className="max-w-48"
          value={limit}
          onChange={(event) => onLimitChange(event.target.value)}
        />
      </Field>
    </>
  );
}
