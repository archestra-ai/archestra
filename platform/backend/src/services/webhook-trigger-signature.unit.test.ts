import { createHmac, randomBytes } from "node:crypto";
import { describe, expect, test } from "vitest";
import type { WebhookTriggerHmac } from "@/types/webhook-trigger";
import {
  validateWebhookSecret,
  verifyWebhookSignature,
} from "./webhook-trigger-signature";

const NOW = new Date("2026-12-22T12:00:00Z");
const NOW_SECONDS = String(Math.floor(NOW.getTime() / 1000));
const body = Buffer.from('{"action":"created","data":{"issue":{"id":"42"}}}');

const hmac = (settings: Partial<WebhookTriggerHmac>): WebhookTriggerHmac => ({
  signatureHeader: "x-signature",
  signaturePrefix: null,
  timestampHeader: null,
  deliveryIdHeader: null,
  ...settings,
});

describe("hmac_sha256 with a prefix", () => {
  const settings = hmac({
    signatureHeader: "x-hub-signature-256",
    signaturePrefix: "sha256=",
    deliveryIdHeader: "x-github-delivery",
  });

  test("matches GitHub's published test vector", () => {
    const result = verifyWebhookSignature({
      scheme: "hmac_sha256",
      hmac: settings,
      secret: "It's a Secret to Everybody",
      rawBody: Buffer.from("Hello, World!"),
      headers: {
        "x-hub-signature-256":
          "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
        "x-github-delivery": "72d3162e-cc78-11e3-81ab-4c9367dc0958",
      },
    });
    expect(result).toMatchObject({
      ok: true,
      deliveryId: "72d3162e-cc78-11e3-81ab-4c9367dc0958",
      // SHA-256 of what GitHub signed: the body alone.
      signedDigest:
        "dffd6021bb2bd5b0af676290809ec3a53191dd81c7f70a4b28688a362182986f",
    });
  });

  test("refuses another body, a missing prefix and a non-hex signature", () => {
    const secret = "It's a Secret to Everybody";
    const good =
      "757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
    const verify = (signature: string, payload = "Hello, World!") =>
      verifyWebhookSignature({
        scheme: "hmac_sha256",
        hmac: settings,
        secret,
        rawBody: Buffer.from(payload),
        headers: { "x-hub-signature-256": signature },
      });
    expect(verify(`sha256=${good}`, "Hello, World?")).toEqual({
      ok: false,
      reason: "bad_signature",
    });
    expect(verify(good)).toEqual({ ok: false, reason: "bad_signature" });
    expect(verify("sha256=zz")).toEqual({ ok: false, reason: "bad_signature" });
  });
});

describe("hmac_sha256 of the body", () => {
  const settings = hmac({
    signatureHeader: "sentry-hook-signature",
    deliveryIdHeader: "request-id",
  });
  const secret = "a".repeat(64);
  const signature = createHmac("sha256", secret).update(body).digest("hex");

  test("accepts the body's HMAC and takes Request-ID as the delivery id", () => {
    expect(
      verifyWebhookSignature({
        scheme: "hmac_sha256",
        hmac: settings,
        secret,
        rawBody: body,
        headers: {
          "sentry-hook-signature": signature,
          "request-id": "req-1",
        },
      }),
    ).toMatchObject({
      ok: true,
      deliveryId: "req-1",
    });
  });

  test("reads the digest as hex, base64 or URL-safe base64, never truncated", () => {
    const digest = createHmac("sha256", secret).update(body).digest();
    const verify = (value: string) =>
      verifyWebhookSignature({
        scheme: "hmac_sha256",
        hmac: settings,
        secret,
        rawBody: body,
        headers: { "sentry-hook-signature": value },
      }).ok;
    expect(verify(digest.toString("hex").toUpperCase())).toBe(true);
    expect(verify(digest.toString("base64"))).toBe(true);
    expect(verify(digest.toString("base64url"))).toBe(true);
    expect(verify(digest.toString("hex").slice(0, 62))).toBe(false);
    expect(verify(digest.subarray(0, 16).toString("base64"))).toBe(false);
  });

  test("refuses a wrong secret and a repeated header", () => {
    expect(
      verifyWebhookSignature({
        scheme: "hmac_sha256",
        hmac: settings,
        secret: "b".repeat(64),
        rawBody: body,
        headers: { "sentry-hook-signature": signature },
      }),
    ).toEqual({ ok: false, reason: "bad_signature" });
    expect(
      verifyWebhookSignature({
        scheme: "hmac_sha256",
        hmac: settings,
        secret,
        rawBody: body,
        headers: { "sentry-hook-signature": [signature, signature] },
      }),
    ).toEqual({ ok: false, reason: "missing_signature" });
  });
});

describe("hmac_sha256 of timestamp and body", () => {
  const settings = hmac({
    signatureHeader: "x-grafana-alerting-signature",
    timestampHeader: "x-grafana-alerting-timestamp",
  });
  const secret = "grafana-signing-secret";
  const sign = (timestamp: string) =>
    createHmac("sha256", secret)
      .update(`${timestamp}:`)
      .update(body)
      .digest("hex");

  test("accepts timestamp:body signed within five minutes", () => {
    const timestamp = String(Number(NOW_SECONDS) - 120);
    expect(
      verifyWebhookSignature({
        scheme: "hmac_sha256",
        hmac: settings,
        secret,
        rawBody: body,
        now: NOW,
        headers: {
          "x-grafana-alerting-signature": sign(timestamp),
          "x-grafana-alerting-timestamp": timestamp,
        },
      }),
    ).toMatchObject({
      ok: true,
      deliveryId: null,
    });
  });

  test("requires the timestamp and refuses a stale one", () => {
    const bodyOnly = createHmac("sha256", secret).update(body).digest("hex");
    expect(
      verifyWebhookSignature({
        scheme: "hmac_sha256",
        hmac: settings,
        secret,
        rawBody: body,
        now: NOW,
        headers: { "x-grafana-alerting-signature": bodyOnly },
      }),
    ).toEqual({ ok: false, reason: "missing_timestamp" });
    const stale = String(Number(NOW_SECONDS) - 301);
    expect(
      verifyWebhookSignature({
        scheme: "hmac_sha256",
        hmac: settings,
        secret,
        rawBody: body,
        now: NOW,
        headers: {
          "x-grafana-alerting-signature": sign(stale),
          "x-grafana-alerting-timestamp": stale,
        },
      }),
    ).toEqual({ ok: false, reason: "stale_timestamp" });
  });
});

describe("standard_webhooks", () => {
  const key = randomBytes(32);
  const secret = `whsec_${key.toString("base64")}`;
  const sign = (id: string, timestamp: string, signingKey = key) =>
    createHmac("sha256", signingKey)
      .update(`${id}.${timestamp}.`)
      .update(body)
      .digest("base64");

  test("accepts any v1 signature in the list, and returns webhook-id", () => {
    const other = sign("msg_1", NOW_SECONDS, randomBytes(32));
    expect(
      verifyWebhookSignature({
        scheme: "standard_webhooks",
        hmac: null,
        secret,
        rawBody: body,
        now: NOW,
        headers: {
          "webhook-id": "msg_1",
          "webhook-timestamp": NOW_SECONDS,
          "webhook-signature": `v1,${other} v1,${sign("msg_1", NOW_SECONDS)}`,
        },
      }),
    ).toMatchObject({
      ok: true,
      deliveryId: "msg_1",
    });
  });

  test("binds the id and timestamp into the signature", () => {
    const signature = sign("msg_1", NOW_SECONDS);
    expect(
      verifyWebhookSignature({
        scheme: "standard_webhooks",
        hmac: null,
        secret,
        rawBody: body,
        now: NOW,
        headers: {
          "webhook-id": "msg_2",
          "webhook-timestamp": NOW_SECONDS,
          "webhook-signature": `v1,${signature}`,
        },
      }),
    ).toEqual({ ok: false, reason: "bad_signature" });
    const later = String(Number(NOW_SECONDS) + 1);
    expect(
      verifyWebhookSignature({
        scheme: "standard_webhooks",
        hmac: null,
        secret,
        rawBody: body,
        now: NOW,
        headers: {
          "webhook-id": "msg_1",
          "webhook-timestamp": later,
          "webhook-signature": `v1,${signature}`,
        },
      }),
    ).toEqual({ ok: false, reason: "bad_signature" });
  });

  test("refuses a stale timestamp and other signature versions", () => {
    const old = String(Number(NOW_SECONDS) - 600);
    expect(
      verifyWebhookSignature({
        scheme: "standard_webhooks",
        hmac: null,
        secret,
        rawBody: body,
        now: NOW,
        headers: {
          "webhook-id": "msg_1",
          "webhook-timestamp": old,
          "webhook-signature": `v1,${sign("msg_1", old)}`,
        },
      }),
    ).toEqual({ ok: false, reason: "stale_timestamp" });
    expect(
      verifyWebhookSignature({
        scheme: "standard_webhooks",
        hmac: null,
        secret,
        rawBody: body,
        now: NOW,
        headers: {
          "webhook-id": "msg_1",
          "webhook-timestamp": NOW_SECONDS,
          "webhook-signature": `v1a,${sign("msg_1", NOW_SECONDS)}`,
        },
      }),
    ).toEqual({ ok: false, reason: "bad_signature" });
  });
});

describe("validateWebhookSecret", () => {
  test("checks each scheme's secret shape", () => {
    expect(
      validateWebhookSecret(
        "standard_webhooks",
        `whsec_${randomBytes(32).toString("base64")}`,
      ),
    ).toBeNull();
    expect(
      validateWebhookSecret(
        "standard_webhooks",
        `whsec_${randomBytes(8).toString("base64")}`,
      ),
    ).toMatch(/24 to 64 bytes/);
    expect(validateWebhookSecret("standard_webhooks", "secret")).toMatch(
      /whsec_/,
    );
    expect(validateWebhookSecret("hmac_sha256", "x".repeat(16))).toBeNull();
    expect(validateWebhookSecret("hmac_sha256", "short")).toMatch(/16/);
  });
});
