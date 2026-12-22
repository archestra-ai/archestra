// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { WebhookSignatureScheme } from "@/types/webhook-trigger";

/** How far a signed timestamp may be from now, either way. */
const WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 5 * 60;

const STANDARD_WEBHOOKS_SECRET_PREFIX = "whsec_";

export type WebhookVerification =
  | {
      ok: true;
      /** The sender's id for this delivery, when its scheme sends one. */
      deliveryId: string | null;
    }
  | { ok: false; reason: string };

/**
 * Checks a delivery against one secret. Every comparison is constant time;
 * the reason is for logs and metrics, never for the sender.
 */
export function verifyWebhookSignature(params: {
  scheme: WebhookSignatureScheme;
  secret: string;
  rawBody: Buffer;
  headers: IncomingHttpHeaders;
  now?: Date;
}): WebhookVerification {
  const { scheme, secret, rawBody, headers } = params;
  const nowSeconds = Math.floor((params.now ?? new Date()).getTime() / 1000);
  switch (scheme) {
    case "github": {
      const signature = header(headers, "x-hub-signature-256");
      if (!signature?.startsWith("sha256=")) {
        return { ok: false, reason: "missing_signature" };
      }
      if (!hexEqual(signature.slice(7), hmacHex(secret, rawBody))) {
        return { ok: false, reason: "bad_signature" };
      }
      return { ok: true, deliveryId: header(headers, "x-github-delivery") };
    }
    case "sentry": {
      const signature = header(headers, "sentry-hook-signature");
      if (!signature) return { ok: false, reason: "missing_signature" };
      // Sentry signs the body alone; its timestamp header is not signed, so
      // it cannot bound replay. The Request-ID dedup does.
      if (!hexEqual(signature, hmacHex(secret, rawBody))) {
        return { ok: false, reason: "bad_signature" };
      }
      return { ok: true, deliveryId: header(headers, "request-id") };
    }
    case "grafana": {
      const signature = header(headers, "x-grafana-alerting-signature");
      const timestamp = header(headers, "x-grafana-alerting-timestamp");
      if (!signature) return { ok: false, reason: "missing_signature" };
      // The timestamp is required: without it Grafana signs the body alone,
      // and a captured delivery could be replayed forever.
      const seconds = parseTimestamp(timestamp);
      if (seconds === null) return { ok: false, reason: "missing_timestamp" };
      if (!withinTolerance(seconds, nowSeconds)) {
        return { ok: false, reason: "stale_timestamp" };
      }
      const signed = Buffer.concat([Buffer.from(`${timestamp}:`), rawBody]);
      if (!hexEqual(signature, hmacHex(secret, signed))) {
        return { ok: false, reason: "bad_signature" };
      }
      // Grafana sends no delivery id; the trigger's dedup window covers it.
      return { ok: true, deliveryId: null };
    }
    case "standard_webhooks": {
      const id = header(headers, "webhook-id");
      const timestamp = header(headers, "webhook-timestamp");
      const signatures = header(headers, "webhook-signature");
      if (!id || !signatures) return { ok: false, reason: "missing_signature" };
      const seconds = parseTimestamp(timestamp);
      if (seconds === null) return { ok: false, reason: "missing_timestamp" };
      if (!withinTolerance(seconds, nowSeconds)) {
        return { ok: false, reason: "stale_timestamp" };
      }
      const key = standardWebhooksKey(secret);
      const expected = createHmac("sha256", key)
        .update(`${id}.${timestamp}.`)
        .update(rawBody)
        .digest();
      // A sender rotating its secret sends one signature per secret.
      const matched = signatures.split(" ").some((entry) => {
        const [version, value] = entry.split(",", 2);
        if (version !== "v1" || !value) return false;
        return bytesEqual(Buffer.from(value, "base64"), expected);
      });
      if (!matched) return { ok: false, reason: "bad_signature" };
      return { ok: true, deliveryId: id };
    }
  }
}

/**
 * Whether a secret has the shape its scheme needs. Sentry's client secret is
 * 64 hex characters; Standard Webhooks secrets are `whsec_` + base64 of 24 to
 * 64 bytes; the others take any secret of at least 16 characters.
 */
export function validateWebhookSecret(
  scheme: WebhookSignatureScheme,
  secret: string,
): string | null {
  if (secret.length > 512) return "The secret is longer than 512 characters.";
  switch (scheme) {
    case "standard_webhooks": {
      if (!secret.startsWith(STANDARD_WEBHOOKS_SECRET_PREFIX)) {
        return "A Standard Webhooks secret starts with whsec_.";
      }
      const encoded = secret.slice(STANDARD_WEBHOOKS_SECRET_PREFIX.length);
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
        return "A Standard Webhooks secret is whsec_ followed by base64.";
      }
      const length = Buffer.from(encoded, "base64").length;
      if (length < 24 || length > 64) {
        return "A Standard Webhooks secret holds 24 to 64 bytes.";
      }
      return null;
    }
    case "sentry":
      return /^[0-9a-f]{64}$/i.test(secret)
        ? null
        : "A Sentry client secret is 64 hexadecimal characters.";
    case "grafana":
    case "github":
      return secret.length >= 16
        ? null
        : "The secret must be at least 16 characters.";
  }
}

function standardWebhooksKey(secret: string): Buffer {
  return Buffer.from(
    secret.slice(STANDARD_WEBHOOKS_SECRET_PREFIX.length),
    "base64",
  );
}

function hmacHex(secret: string, data: Buffer): string {
  return createHmac("sha256", secret).update(data).digest("hex");
}

function hexEqual(received: string, expected: string): boolean {
  if (!/^[0-9a-fA-F]+$/.test(received)) return false;
  return bytesEqual(Buffer.from(received, "hex"), Buffer.from(expected, "hex"));
}

function bytesEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

function header(headers: IncomingHttpHeaders, name: string): string | null {
  const value = headers[name];
  // A repeated header is ambiguous; refuse it rather than pick one.
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parseTimestamp(value: string | null): number | null {
  if (!value || !/^\d{1,12}$/.test(value)) return null;
  return Number(value);
}

function withinTolerance(seconds: number, nowSeconds: number): boolean {
  return Math.abs(nowSeconds - seconds) <= WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS;
}
