// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type {
  WebhookSignatureScheme,
  WebhookTriggerHmac,
} from "@/types/webhook-trigger";

/** How far a signed timestamp may be from now, either way. */
const WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 5 * 60;

const STANDARD_WEBHOOKS_SECRET_PREFIX = "whsec_";

export type WebhookVerification =
  | {
      ok: true;
      /** The sender's id for this delivery, when its scheme sends one. */
      deliveryId: string | null;
      /**
       * SHA-256 of exactly what the signature covers. Two requests with the
       * same digest are one delivery sent twice, whatever unsigned id they
       * carry.
       */
      signedDigest: string;
    }
  | { ok: false; reason: string };

/**
 * Checks a delivery against one secret. Every comparison is constant time;
 * the reason is for logs and metrics, never for the sender.
 */
export function verifyWebhookSignature(params: {
  scheme: WebhookSignatureScheme;
  hmac: WebhookTriggerHmac | null;
  secret: string;
  rawBody: Buffer;
  headers: IncomingHttpHeaders;
  now?: Date;
}): WebhookVerification {
  const { scheme, secret, rawBody, headers } = params;
  const nowSeconds = Math.floor((params.now ?? new Date()).getTime() / 1000);
  switch (scheme) {
    case "hmac_sha256": {
      if (!params.hmac) return { ok: false, reason: "no_hmac_settings" };
      const { signatureHeader, signaturePrefix, timestampHeader } = params.hmac;
      let signature = header(headers, signatureHeader);
      if (!signature) return { ok: false, reason: "missing_signature" };
      if (signaturePrefix) {
        if (!signature.startsWith(signaturePrefix)) {
          return { ok: false, reason: "bad_signature" };
        }
        signature = signature.slice(signaturePrefix.length);
      }
      let signed = rawBody;
      if (timestampHeader) {
        // A sender that signs a timestamp is held to it: without one, a
        // captured delivery could be replayed forever.
        const timestamp = header(headers, timestampHeader);
        const seconds = parseTimestamp(timestamp);
        if (seconds === null) return { ok: false, reason: "missing_timestamp" };
        if (!withinTolerance(seconds, nowSeconds)) {
          return { ok: false, reason: "stale_timestamp" };
        }
        signed = Buffer.concat([Buffer.from(`${timestamp}:`), rawBody]);
      }
      const received = decodeDigest(signature);
      const expected = createHmac("sha256", secret).update(signed).digest();
      if (!received || !bytesEqual(received, expected)) {
        return { ok: false, reason: "bad_signature" };
      }
      // The delivery id, when the sender sends one, is not signed: replay
      // is bounded by the signed digest, the id only recognizes retries.
      const deliveryId = params.hmac.deliveryIdHeader
        ? header(headers, params.hmac.deliveryIdHeader)
        : null;
      return { ok: true, deliveryId, signedDigest: sha256Hex(signed) };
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
      const signed = Buffer.concat([
        Buffer.from(`${id}.${timestamp}.`),
        rawBody,
      ]);
      const expected = createHmac("sha256", key).update(signed).digest();
      // A sender rotating its secret sends one signature per secret.
      const matched = signatures.split(" ").some((entry) => {
        const [version, value] = entry.split(",", 2);
        if (version !== "v1" || !value) return false;
        return bytesEqual(Buffer.from(value, "base64"), expected);
      });
      if (!matched) return { ok: false, reason: "bad_signature" };
      return { ok: true, deliveryId: id, signedDigest: sha256Hex(signed) };
    }
  }
}

/**
 * Whether a secret has the shape its scheme needs. Standard Webhooks secrets
 * are `whsec_` + base64 of 24 to 64 bytes; an HMAC secret is at least 16
 * characters.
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
    case "hmac_sha256":
      return secret.length >= 16
        ? null
        : "The secret must be at least 16 characters.";
  }
}

/**
 * An HMAC-SHA256 digest as the sender wrote it: 64 hex characters, or base64
 * (standard or URL-safe) of 32 bytes. Anything else is no digest.
 */
function decodeDigest(value: string): Buffer | null {
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, "hex");
  if (!/^[A-Za-z0-9+/_-]{43}=?$/.test(value)) return null;
  const bytes = Buffer.from(
    value.replace(/-/g, "+").replace(/_/g, "/"),
    "base64",
  );
  return bytes.length === 32 ? bytes : null;
}

function standardWebhooksKey(secret: string): Buffer {
  return Buffer.from(
    secret.slice(STANDARD_WEBHOOKS_SECRET_PREFIX.length),
    "base64",
  );
}

function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function bytesEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

function header(headers: IncomingHttpHeaders, name: string): string | null {
  const value = headers[name];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parseTimestamp(value: string | null): number | null {
  if (!value || !/^\d{1,12}$/.test(value)) return null;
  return Number(value);
}

function withinTolerance(seconds: number, nowSeconds: number): boolean {
  return Math.abs(nowSeconds - seconds) <= WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS;
}
