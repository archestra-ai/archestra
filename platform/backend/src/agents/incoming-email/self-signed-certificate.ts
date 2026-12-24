import { generateKeyPair, randomBytes, sign } from "node:crypto";
import { promisify } from "node:util";

/**
 * A self-signed certificate (DER, base64) whose private key is thrown away.
 *
 * Microsoft Graph only sends its signed validation tokens on subscriptions that
 * ask for encrypted message data, and those need a certificate to encrypt to.
 * The mail itself is read through the Graph API, never from the notification,
 * so nothing has to decrypt that data and no key is left to protect.
 */
export async function createDiscardedKeyCertificate(
  now = new Date(),
): Promise<string> {
  const { publicKey, privateKey } = await promisify(generateKeyPair)("rsa", {
    modulusLength: 2048,
  });
  const notAfter = new Date(now);
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + VALIDITY_YEARS);

  const name = sequence(
    der(TAG.set, sequence(COMMON_NAME_OID, der(TAG.utf8String, "archestra"))),
  );
  const tbsCertificate = sequence(
    // A leading 0x01 keeps the serial positive and minimally encoded.
    der(TAG.integer, Buffer.concat([Buffer.from([1]), randomBytes(15)])),
    SHA256_WITH_RSA,
    name,
    sequence(utcTime(now), utcTime(notAfter)),
    name,
    publicKey.export({ type: "spki", format: "der" }),
  );
  const signature = sign("sha256", tbsCertificate, privateKey);
  return sequence(
    tbsCertificate,
    SHA256_WITH_RSA,
    der(TAG.bitString, Buffer.concat([Buffer.from([0]), signature])),
  ).toString("base64");
}

// =============================================================================
// Internal helpers
// =============================================================================

/** Outlives any subscription, which keeps its certificate across renewals. */
const VALIDITY_YEARS = 10;

const TAG = {
  integer: 0x02,
  bitString: 0x03,
  utf8String: 0x0c,
  utcTime: 0x17,
  sequence: 0x30,
  set: 0x31,
} as const;

/** 2.5.4.3 */
const COMMON_NAME_OID = Buffer.from("0603550403", "hex");
/** SEQUENCE { 1.2.840.113549.1.1.11, NULL } */
const SHA256_WITH_RSA = Buffer.from("300d06092a864886f70d01010b0500", "hex");

function der(tag: number, content: Buffer | string): Buffer {
  const body = Buffer.from(content);
  if (body.length < 0x80) {
    return Buffer.concat([Buffer.from([tag, body.length]), body]);
  }
  const hex = body.length.toString(16);
  const length = Buffer.from(
    hex.padStart(hex.length + (hex.length % 2), "0"),
    "hex",
  );
  return Buffer.concat([
    Buffer.from([tag, 0x80 | length.length]),
    length,
    body,
  ]);
}

function sequence(...parts: Buffer[]): Buffer {
  return der(TAG.sequence, Buffer.concat(parts));
}

/** YYMMDDHHMMSSZ, valid for years before 2050. */
function utcTime(date: Date): Buffer {
  const digits = date.toISOString().replace(/\D/g, "").slice(2, 14);
  return der(TAG.utcTime, `${digits}Z`);
}
