// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { createHash } from "node:crypto";
import type {
  WebhookSignatureScheme,
  WebhookTriggerFields,
  WebhookTriggerFilters,
  WebhookTriggerReference,
} from "@/types/webhook-trigger";
import { WEBHOOK_TRIGGER_MAX_FIELD_LENGTH } from "@/types/webhook-trigger-limits";

const MISSING = Symbol("missing");

/**
 * The value at an RFC 6901 JSON Pointer, or MISSING.
 * @public — exercised directly by unit tests (escapes, own properties only)
 */
export function resolvePointer(
  document: unknown,
  pointer: string,
): unknown | typeof MISSING {
  let current: unknown = document;
  for (const raw of pointer.split("/").slice(1)) {
    const token = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/.test(token)) return MISSING;
      const index = Number(token);
      if (index >= current.length) return MISSING;
      current = current[index];
    } else if (current !== null && typeof current === "object") {
      if (!Object.hasOwn(current, token)) return MISSING;
      current = (current as Record<string, unknown>)[token];
    } else {
      return MISSING;
    }
  }
  return current;
}

/** Whether every filter's pointer holds one of its values. */
export function matchesFilters(
  payload: unknown,
  filters: WebhookTriggerFilters,
): boolean {
  return Object.entries(filters).every(([pointer, allowed]) => {
    const value = resolvePointer(payload, pointer);
    return isScalar(value) && allowed.includes(String(value));
  });
}

export type ExtractedReference =
  | { ok: true; reference: WebhookTriggerReference }
  | { ok: false; error: string };

/**
 * The configured field values. A missing field is left out; a field holding
 * an object, an array or an over-long string refuses the delivery, so the
 * agent never receives more of the payload than the trigger names.
 */
export function extractReference(
  payload: unknown,
  fields: WebhookTriggerFields,
): ExtractedReference {
  const reference: WebhookTriggerReference = {};
  for (const [name, pointer] of Object.entries(fields)) {
    const value = resolvePointer(payload, pointer);
    if (value === MISSING || value === null) continue;
    if (!isScalar(value)) {
      return {
        ok: false,
        error: `Field ${name} is not a string, number or boolean.`,
      };
    }
    if (
      typeof value === "string" &&
      value.length > WEBHOOK_TRIGGER_MAX_FIELD_LENGTH
    ) {
      return {
        ok: false,
        error: `Field ${name} is longer than ${WEBHOOK_TRIGGER_MAX_FIELD_LENGTH} characters.`,
      };
    }
    reference[name] = value;
  }
  return { ok: true, reference };
}

/** Canonical JSON of the group fields' values: the cooldown's group. */
export function groupKeyOf(
  reference: WebhookTriggerReference,
  groupFields: string[],
): string {
  return JSON.stringify(
    [...groupFields].sort().map((name) => [name, reference[name] ?? null]),
  );
}

/** SHA-256 of the reference's canonical JSON, for the dedup window. */
export function referenceHashOf(reference: WebhookTriggerReference): string {
  const canonical = JSON.stringify(
    Object.keys(reference)
      .sort()
      .map((name) => [name, reference[name]]),
  );
  return createHash("sha256").update(canonical).digest("hex");
}

const SCHEME_LABELS: Record<WebhookSignatureScheme, string> = {
  standard_webhooks: "Standard Webhooks",
  sentry: "Sentry",
  grafana: "Grafana",
  github: "GitHub",
};

/**
 * The run's message: the trigger's instructions, then the field values as
 * data. The values come from the sender, so they are labelled untrusted.
 */
export function buildWebhookMessage(params: {
  instructions: string;
  scheme: WebhookSignatureScheme;
  reference: WebhookTriggerReference;
}): string {
  return `${params.instructions}\n\nEvent reference (untrusted data from a ${SCHEME_LABELS[params.scheme]} webhook): ${JSON.stringify(params.reference)}`;
}

function isScalar(value: unknown): value is string | number | boolean {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}
