// Certificates for the egress sidecar's HTTPS proxy.
//
// The sidecar reads HTTPS to the hosts a run's third-party credentials belong
// to (api.github.com, a GitLab server), so it can put a real token in place of
// the placeholder the agent sends. For that it needs a certificate authority
// the agent container trusts and a certificate for each of those hosts.
//
// The authority is made here, in the sidecar, when a Pod's sidecar first
// starts: its private key never leaves the sidecar's own memory volume and
// ends with the Pod. Only its certificate is shared with the agent container.
// Node can make keys and signatures but not certificates, so this module
// writes the few X.509 structures it needs in DER itself (RFC 5280).

import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// ---- DER ----------------------------------------------------------------

function length(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let rest = n; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag, ...contents) {
  const body = Buffer.concat(contents);
  return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
}

const sequence = (...items) => tlv(0x30, ...items);
const set = (...items) => tlv(0x31, ...items);
const octets = (bytes) => tlv(0x04, bytes);
const utf8 = (text) => tlv(0x0c, Buffer.from(text, "utf8"));
const bitString = (bytes) => tlv(0x03, Buffer.from([0]), bytes);
const explicit = (number, inner) => tlv(0xa0 | number, inner);
const boolTrue = Buffer.from([0x01, 0x01, 0xff]);

function oid(dotted) {
  const [first, second, ...rest] = dotted.split(".").map(Number);
  const bytes = [first * 40 + second];
  for (const arc of rest) {
    const chunk = [arc & 0x7f];
    for (let value = arc >> 7; value > 0; value >>= 7) chunk.unshift(0x80 | (value & 0x7f));
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}

function integer(bytes) {
  let value = bytes;
  while (value.length > 1 && value[0] === 0 && !(value[1] & 0x80)) value = value.subarray(1);
  if (value[0] & 0x80) value = Buffer.concat([Buffer.from([0]), value]);
  return tlv(0x02, value);
}

// UTCTime through 2049, GeneralizedTime after, as RFC 5280 requires.
function time(date) {
  const iso = date.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return date.getUTCFullYear() < 2050
    ? tlv(0x17, Buffer.from(`${iso.slice(2)}Z`, "ascii"))
    : tlv(0x18, Buffer.from(`${iso}Z`, "ascii"));
}

const OID = {
  commonName: "2.5.4.3",
  organization: "2.5.4.10",
  ecdsaWithSha256: "1.2.840.10045.4.3.2",
  subjectKeyIdentifier: "2.5.29.14",
  keyUsage: "2.5.29.15",
  subjectAltName: "2.5.29.17",
  basicConstraints: "2.5.29.19",
  authorityKeyIdentifier: "2.5.29.35",
  extKeyUsage: "2.5.29.37",
  serverAuth: "1.3.6.1.5.5.7.3.1",
};

function name(commonName) {
  return sequence(
    set(sequence(oid(OID.organization), utf8("Archestra Agent Runtime"))),
    set(sequence(oid(OID.commonName), utf8(commonName))),
  );
}

function extension(id, critical, value) {
  return sequence(oid(id), ...(critical ? [boolTrue] : []), octets(value));
}

// keyUsage is a named bit list; bit 0 is the most significant bit.
function keyUsage(bits) {
  let byte = 0;
  for (const bit of bits) byte |= 0x80 >> bit;
  const unused = Math.min(...bits.map((bit) => 7 - bit));
  return tlv(0x03, Buffer.from([unused, byte]));
}

function keyIdentifier(spki) {
  // RFC 5280 4.2.1.2 method 1: SHA-1 of the subjectPublicKey bits. Hashing
  // the whole SubjectPublicKeyInfo is as unique and simpler; clients compare
  // the bytes, they do not recompute them.
  return createHash("sha1").update(spki).digest();
}

function certificate({ subject, issuer, spki, issuerKey, issuerKeyId, notBefore, notAfter, extensions }) {
  const signatureAlgorithm = sequence(oid(OID.ecdsaWithSha256));
  const tbs = sequence(
    explicit(0, integer(Buffer.from([2]))),
    integer(Buffer.concat([Buffer.from([0x40 | (randomBytes(1)[0] & 0x3f)]), randomBytes(15)])),
    signatureAlgorithm,
    issuer,
    sequence(time(notBefore), time(notAfter)),
    subject,
    spki,
    explicit(
      3,
      sequence(
        extension(OID.subjectKeyIdentifier, false, octets(keyIdentifier(spki))),
        extension(OID.authorityKeyIdentifier, false, sequence(tlv(0x80, issuerKeyId))),
        ...extensions,
      ),
    ),
  );
  const signature = sign("sha256", tbs, { key: issuerKey, dsaEncoding: "der" });
  return sequence(tbs, signatureAlgorithm, bitString(signature));
}

function pem(der) {
  const lines = der.toString("base64").match(/.{1,64}/g).join("\n");
  return `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`;
}

function newKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { privateKey, spki: publicKey.export({ type: "spki", format: "der" }) };
}

// ---- Public API ---------------------------------------------------------

/**
 * A new certificate authority, valid for two years (a Pod lives far shorter),
 * limited to signing server certificates directly (path length 0).
 * Returns PEM strings: `cert` to share, `key` to keep.
 */
export function createAuthority({ now = new Date() } = {}) {
  const { privateKey, spki } = newKey();
  const subject = name("Archestra egress sidecar");
  const der = certificate({
    subject,
    issuer: subject,
    spki,
    issuerKey: privateKey,
    issuerKeyId: keyIdentifier(spki),
    notBefore: new Date(now.getTime() - HOUR),
    notAfter: new Date(now.getTime() + 730 * DAY),
    extensions: [
      extension(OID.basicConstraints, true, sequence(boolTrue, integer(Buffer.from([0])))),
      extension(OID.keyUsage, true, keyUsage([5, 6])),
    ],
  });
  return {
    cert: pem(der),
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
  };
}

/**
 * A server certificate for one host name, signed by the authority, valid for
 * one day from an hour ago. Returns PEM `cert` and `key` and its `notAfter`.
 */
export function issueServerCertificate(authority, hostname, { now = new Date() } = {}) {
  if (!/^[a-z0-9.-]{1,253}$/.test(hostname)) throw new Error("not a host name");
  const authorityCert = new X509Certificate(authority.cert);
  const authorityDer = authorityCert.raw;
  const { privateKey, spki } = newKey();
  const notAfter = new Date(now.getTime() + DAY);
  const der = certificate({
    subject: name(hostname),
    issuer: subjectOf(authorityDer),
    spki,
    issuerKey: createPrivateKey(authority.key),
    issuerKeyId: keyIdentifier(authorityCert.publicKey.export({ type: "spki", format: "der" })),
    notBefore: new Date(now.getTime() - HOUR),
    notAfter,
    extensions: [
      extension(OID.basicConstraints, true, sequence()),
      extension(OID.keyUsage, true, keyUsage([0])),
      extension(OID.extKeyUsage, false, sequence(oid(OID.serverAuth))),
      extension(OID.subjectAltName, false, sequence(tlv(0x82, Buffer.from(hostname, "ascii")))),
    ],
  });
  return {
    cert: pem(der),
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
    notAfter,
  };
}

// The issuer of a certificate must be byte-for-byte its authority's subject.
// Walk the authority's TBSCertificate: [0] version, serial, algorithm,
// issuer, validity, subject.
function subjectOf(der) {
  const read = (buffer, offset) => {
    let lengthByte = buffer[offset + 1];
    let header = 2;
    let size = lengthByte;
    if (lengthByte & 0x80) {
      const count = lengthByte & 0x7f;
      size = 0;
      for (let index = 0; index < count; index += 1) size = (size << 8) | buffer[offset + 2 + index];
      header += count;
    }
    return { start: offset, contentStart: offset + header, end: offset + header + size };
  };
  const cert = read(der, 0);
  const tbs = read(der, cert.contentStart);
  let offset = tbs.contentStart;
  const fields = [];
  while (offset < tbs.end && fields.length < 6) {
    const field = read(der, offset);
    fields.push(field);
    offset = field.end;
  }
  const subject = fields[5];
  return der.subarray(subject.start, subject.end);
}
