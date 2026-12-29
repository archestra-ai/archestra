"use client";

import { useEffect, useState } from "react";
import type { SavedMember } from "@/app/llm/model-pools/_parts/pool-form";
import { Chip } from "@/components/kit/chip";
import { Tooltip } from "@/components/kit/tooltip";
import type { ModelPool } from "@/lib/model-pools.query";
import { isBenched, secondsLeft } from "./pool-logic";

/**
 * A pool's health in a few words: "All healthy", "Every member off", or how
 * many members are cooling down and the longest wait ("2 cooling down,
 * 23 s"), ticking every second. Cooling down is a warning, not blue: blue is
 * for links.
 */
export function PoolHealthChip({ pool }: { pool: ModelPool }) {
  const benched = useBenchedMembers(pool.members);
  const on = pool.members.some((member) => member.enabled);
  if (!on) {
    return (
      <Chip tone="muted" dot="hollow">
        Every member off
      </Chip>
    );
  }
  if (benched.length === 0) {
    return (
      <Chip tone="success" dot>
        All healthy
      </Chip>
    );
  }
  const longest = Math.max(...benched.map((member) => member.secondsLeft));
  return (
    <Chip tone="warning" dot className="tabular-nums">
      {benched.length} cooling down, {longest} s
    </Chip>
  );
}

/**
 * "Cooling down, 23 s" while a member is skipped after a failure, with the
 * reason on hover. Nothing while it answers.
 */
export function MemberCooldownChip({ saved }: { saved: SavedMember | null }) {
  const now = useNow(!!saved?.benchedUntil);
  const left = secondsLeft(saved?.benchedUntil ?? null, now);
  if (!saved?.enabled || left <= 0) return null;
  const chip = (
    <Chip tone="warning" dot className="tabular-nums">
      Cooling down, {left} s
    </Chip>
  );
  return saved.benchReason ? (
    <Tooltip content={saved.benchReason}>{chip}</Tooltip>
  ) : (
    chip
  );
}

/** "2 cooling down" on a folded order, whose rows are hidden. */
export function FoldedCooldown({ saved }: { saved: SavedMember[] }) {
  const benched = useBenchedMembers(saved);
  if (benched.length === 0) return null;
  return <span className="text-warning">{benched.length} cooling down</span>;
}

/** Members benched right now, with their seconds left. */
function useBenchedMembers(members: SavedMember[]) {
  const now = useNow(members.some((member) => member.benchedUntil !== null));
  return members.flatMap((member) =>
    isBenched(member, now)
      ? [{ ...member, secondsLeft: secondsLeft(member.benchedUntil, now) }]
      : [],
  );
}

/** The time, ticking every second while `ticking`. */
export function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}
