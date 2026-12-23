// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

/** The marks a label can put on a call, which the battery declares. */
export type DriveMark = "blocked" | typeof REVIEW;

/** What the organization decided for files with one label, or one choice of it. */
export type DriveLabelRule = { label: string; action: Action };

/**
 * The label rules in the Drive check's `hint`, one on each line:
 * `label <label id>[/<choice id>]: self | company | review | blocked`.
 * The policy composer refuses any other line, so one here is a fault.
 */
export function parseLabelRules(hint: string | undefined): DriveLabelRule[] {
  return (hint ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const rule = RULE.exec(line);
      if (!rule) throw new Error("Unknown Google Drive label rule");
      return { label: rule[1], action: rule[2] as Action };
    });
}

/**
 * The strictest outcome of the rules that match `applied`, or of every rule
 * when the labels on the file are unknown. A label can only narrow who gets
 * the content, never widen it.
 */
export function labelVerdict(rules: DriveLabelRule[], applied?: string[]) {
  const actions = new Set(
    rules
      .filter(({ label }) => !applied || applied.includes(label))
      .map(({ action }) => action),
  );
  const mark: DriveMark | undefined = actions.has("blocked")
    ? "blocked"
    : actions.has("review")
      ? REVIEW
      : undefined;
  return {
    // Content that needs a person's approval is not the company's to pass on.
    audience:
      mark || actions.has("self")
        ? ("self" as const)
        : actions.has("company")
          ? ("company" as const)
          : ("public" as const),
    mark,
  };
}

/** True where a rule keeps some files from being read without a person's approval. */
export function limitsFiles(rules: DriveLabelRule[]) {
  return rules.some(
    ({ action }) => action === "blocked" || action === "review",
  );
}

// === Internal ===

type Action = "self" | "company" | "review" | "blocked";
const REVIEW = "google-workspace-review";
const RULE =
  /^label ([A-Za-z0-9]+(?:\/[A-Za-z0-9_]+)?): (self|company|review|blocked)$/;
