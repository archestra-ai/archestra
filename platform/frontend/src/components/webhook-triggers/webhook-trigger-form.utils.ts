// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import type { WebhookSignatureScheme } from "@/lib/webhook-trigger.query";

export const SIGNATURE_SCHEMES: {
  value: WebhookSignatureScheme;
  label: string;
  secretHint: string;
}[] = [
  {
    value: "standard_webhooks",
    label: "Standard Webhooks",
    secretHint: "A whsec_… secret.",
  },
  {
    value: "github",
    label: "HMAC-SHA256 in X-Hub-Signature-256",
    secretHint: "At least 16 characters.",
  },
  {
    value: "sentry",
    label: "HMAC-SHA256 in Sentry-Hook-Signature",
    secretHint: "64 hexadecimal characters.",
  },
  {
    value: "grafana",
    label: "HMAC-SHA256 of timestamp and body in X-Grafana-Alerting-Signature",
    secretHint:
      "At least 16 characters. The sender puts the timestamp in X-Grafana-Alerting-Timestamp.",
  },
];

export function schemeLabel(scheme: WebhookSignatureScheme): string {
  return (
    SIGNATURE_SCHEMES.find((option) => option.value === scheme)?.label ?? scheme
  );
}

/** `name = /pointer` per line. */
export function fieldsToText(fields: Record<string, string>): string {
  return Object.entries(fields)
    .map(([name, pointer]) => `${name} = ${pointer}`)
    .join("\n");
}

/** `/pointer = value, value` per line. */
export function filtersToText(filters: Record<string, string[]>): string {
  return Object.entries(filters)
    .map(([pointer, values]) => `${pointer} = ${values.join(", ")}`)
    .join("\n");
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

function lines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function splitPair(line: string): [string, string] | null {
  const at = line.indexOf("=");
  if (at < 1) return null;
  return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
}

export function parseFields(text: string): Parsed<Record<string, string>> {
  const value: Record<string, string> = {};
  for (const line of lines(text)) {
    const pair = splitPair(line);
    if (!pair || !pair[1].startsWith("/")) {
      return {
        ok: false,
        error: `Write each field as name = /json/pointer: “${line}”`,
      };
    }
    if (pair[0] in value) {
      return { ok: false, error: `The field “${pair[0]}” is listed twice.` };
    }
    value[pair[0]] = pair[1];
  }
  return { ok: true, value };
}

export function parseFilters(text: string): Parsed<Record<string, string[]>> {
  const value: Record<string, string[]> = {};
  for (const line of lines(text)) {
    const pair = splitPair(line);
    const values = pair?.[1]
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    if (!pair || !pair[0].startsWith("/") || !values?.length) {
      return {
        ok: false,
        error: `Write each filter as /json/pointer = value, value: “${line}”`,
      };
    }
    value[pair[0]] = values;
  }
  return { ok: true, value };
}

export function parseNames(text: string): string[] {
  return text
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
}

/** Empty means "none"; anything else must be a whole number of seconds. */
export function parseSeconds(text: string): Parsed<number | null> {
  return parseWhole(text, 1, "Use a whole number of seconds.");
}

/** Minutes a replaced secret keeps working, as seconds; empty is 0. */
export function parseGraceMinutes(text: string): Parsed<number> {
  const parsed = parseWhole(text, 0, "Use a whole number of minutes.");
  if (!parsed.ok) return parsed;
  return { ok: true, value: (parsed.value ?? 0) * 60 };
}

/**
 * The keys of `next` whose values differ from `current`, compared by
 * content: object key order does not count as a change.
 */
export function changedValues<T extends Record<string, unknown>>(
  next: T,
  current: Record<string, unknown>,
): Partial<T> {
  const changed: Partial<T> = {};
  for (const key of Object.keys(next) as (keyof T & string)[]) {
    if (canonical(next[key]) !== canonical(current[key])) {
      changed[key] = next[key];
    }
  }
  return changed;
}

function canonical(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, inner: unknown) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner).sort(([a], [b]) => a.localeCompare(b)),
        )
      : inner,
  );
}

function parseWhole(
  text: string,
  minimum: number,
  error: string,
): Parsed<number | null> {
  const trimmed = text.trim();
  if (!trimmed) return { ok: true, value: null };
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < minimum) return { ok: false, error };
  return { ok: true, value };
}
