/**
 * The date a knowledge document is about, for ranking "our last daily
 * meeting" style queries. Returns epoch milliseconds (UTC), or null when the
 * document carries no usable date.
 *
 * Precedence, most to least telling:
 * 1. A date in the title. Meeting notes, reports and minutes are usually
 *    titled with the day they cover, which no timestamp can know.
 * 2. When the source created the document.
 * 3. When the source last modified it. Last, because editing an old note
 *    today must not make it the latest one.
 *
 * Content is never parsed: a body mentions many dates, few of them its own.
 *
 * A title dated after today (tomorrow's agenda) is about something that has
 * not happened yet, so the document counts as undated rather than falling
 * back to its creation time, which would make it look like the latest.
 */
export function documentDate(
  document: { title: string; metadata: Record<string, unknown> | null },
  now: Date,
): number | null {
  const titleDate = latestTitleDate(document.title);
  if (titleDate !== null) {
    return titleDate <= latestLocalToday(now) ? titleDate : null;
  }
  const metadata = document.metadata ?? {};
  return (
    firstMetadataDate(metadata, CREATED_KEYS) ??
    firstMetadataDate(metadata, MODIFIED_KEYS)
  );
}

// ===== Internal helpers =====

// The metadata keys connectors store these timestamps under (Google Drive,
// Notion, OneDrive/SharePoint, Jira, Dropbox, Salesforce).
const CREATED_KEYS = ["createdTime", "createdDateTime", "created"];
const MODIFIED_KEYS = [
  "modifiedTime",
  "lastModifiedDateTime",
  "lastEditedTime",
  "lastModifiedDate",
  "clientModified",
  "serverModified",
  "updated",
];

const MONTHS = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];
const MONTH_NAME =
  "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";
const YEAR = "((?:19|20)\\d{2})";

// Only unambiguous forms: year first (2026-12-07, 2026/12/07) or a real month
// name (Dec 7, 2026 / 7 December 2026). "12/07/2026" is skipped because it
// reads as July 12 in most of the world, and dotted forms because they are
// usually versions ("IDE 2024.1.2").
const YEAR_FIRST = new RegExp(`\\b${YEAR}[-/](\\d{1,2})[-/](\\d{1,2})\\b`, "g");
const MONTH_DAY_YEAR = new RegExp(
  `\\b${MONTH_NAME}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+${YEAR}\\b`,
  "gi",
);
const DAY_MONTH_YEAR = new RegExp(
  `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH_NAME},?\\s+${YEAR}\\b`,
  "gi",
);

/** A title naming a range ("Sprint 2026-11-30 to 2026-12-11") dates by its end. */
function latestTitleDate(title: string): number | null {
  const found: number[] = [];
  for (const [, y, m, d] of title.matchAll(YEAR_FIRST)) {
    found.push(utcDate(Number(y), Number(m), Number(d)));
  }
  for (const [, month, d, y] of title.matchAll(MONTH_DAY_YEAR)) {
    found.push(utcDate(Number(y), monthNumber(month), Number(d)));
  }
  for (const [, d, month, y] of title.matchAll(DAY_MONTH_YEAR)) {
    found.push(utcDate(Number(y), monthNumber(month), Number(d)));
  }
  const valid = found.filter((t) => !Number.isNaN(t));
  return valid.length > 0 ? Math.max(...valid) : null;
}

function monthNumber(name: string): number {
  return MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
}

/** NaN unless the parts name a real calendar day (no February 30). */
function utcDate(year: number, month: number, day: number): number {
  const time = Date.UTC(year, month - 1, day);
  const date = new Date(time);
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? time
    : Number.NaN;
}

/**
 * The start of the latest calendar day it is anywhere right now (UTC+14), so
 * a title dated with someone's local "today" is never mistaken for the future.
 */
function latestLocalToday(now: Date): number {
  const ahead = new Date(now.getTime() + 14 * 60 * 60 * 1000);
  return Date.UTC(
    ahead.getUTCFullYear(),
    ahead.getUTCMonth(),
    ahead.getUTCDate(),
  );
}

function firstMetadataDate(
  metadata: Record<string, unknown>,
  keys: string[],
): number | null {
  for (const key of keys) {
    const value = metadata[key];
    if (typeof value !== "string") continue;
    const time = Date.parse(value);
    if (!Number.isNaN(time)) return time;
  }
  return null;
}
