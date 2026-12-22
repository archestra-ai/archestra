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
    label: "Standard Webhooks (PostHog, Svix, …)",
    secretHint: "The whsec_… signing secret the sender shows.",
  },
  {
    value: "sentry",
    label: "Sentry",
    secretHint: "The integration's client secret.",
  },
  {
    value: "grafana",
    label: "Grafana alerting",
    secretHint: "The HMAC secret set on the contact point.",
  },
  {
    value: "github",
    label: "GitHub",
    secretHint: "The webhook's secret.",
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
  const trimmed = text.trim();
  if (!trimmed) return { ok: true, value: null };
  const seconds = Number(trimmed);
  if (!Number.isInteger(seconds) || seconds < 1) {
    return { ok: false, error: "Use a whole number of seconds." };
  }
  return { ok: true, value: seconds };
}
