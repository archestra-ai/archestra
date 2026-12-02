import { ApiError } from "@archestra/shared/types";
import { isUniqueConstraintError } from "./db";

/**
 * Write a row whose name was checked first. A unique violation on one of the
 * resource's name constraints means another save won between the check and
 * the write, so the check is run again: it now sees the winner and throws the
 * resource's own answer. If it sees nothing (the winner is gone), write once
 * more; a second violation answers with `taken`.
 *
 * Call it outside any open transaction: a violation aborts the transaction it
 * happens in, so `write` must own its transaction.
 */
export async function saveWithNameCheck<T, Checked = void>(params: {
  /** What the first-line check returned. */
  checked: Checked;
  /** The same check again. Throws the resource's answer when the name is held. */
  recheck: () => Promise<Checked>;
  write: (checked: Checked) => Promise<T>;
  isNameViolation: (error: unknown) => boolean;
  /** The resource's answer with the requested name. */
  taken: () => Error;
}): Promise<T> {
  let checked = params.checked;
  for (let attempt = 1; ; attempt++) {
    try {
      return await params.write(checked);
    } catch (error) {
      if (error instanceof NameChangedDuringCheck) {
        if (attempt === MAX_WRITES) throw error;
        checked = await params.recheck();
        continue;
      }
      if (!params.isNameViolation(error)) throw error;
      if (attempt === MAX_WRITES) throw params.taken();
      checked = await params.recheck();
    }
  }
}

/** A zero-row guarded update must retry against the latest name (or deletion). */
export function assertNameUpdateMatched(row: unknown, guarded: boolean) {
  if (!row && guarded) throw new NameChangedDuringCheck();
}

/** Whether an error is a unique violation of one of `constraints`. */
export function violatesAny(...constraints: string[]) {
  return (error: unknown): boolean =>
    constraints.some((constraint) =>
      isUniqueConstraintError(error, constraint),
    );
}

/**
 * The unique index on `resource_name_claims` that holds active name claims
 * across named resources (see models/_shared/name-claim.ts).
 */
export const RESOURCE_NAME_CLAIMS_UNIQUE_INDEX =
  "resource_name_claims_name_key_uidx";

/** Whether an error is a unique violation of the shared name-claims index. */
export const isResourceNameClaimViolation = violatesAny(
  RESOURCE_NAME_CLAIMS_UNIQUE_INDEX,
);

/** The name claim index an error is a unique violation of, if any. */
export function violatedNameClaimIndex(error: unknown): string | undefined {
  return isResourceNameClaimViolation(error)
    ? RESOURCE_NAME_CLAIMS_UNIQUE_INDEX
    : undefined;
}

// === Internal helpers

/** The UPDATE's original name or Base URL no longer matched its check. */
class NameChangedDuringCheck extends ApiError {
  constructor() {
    super(
      409,
      "This item changed while you were saving it. Refresh and try again.",
    );
  }
}

const MAX_WRITES = 2;
