import {
  createPrivateKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  X509Certificate,
} from "node:crypto";
import { createSecureContext, type SecureContext } from "node:tls";

/**
 * The certificate authority the HTTPS proxy mints its per-host certificates
 * with, and the minting itself.
 *
 * Node can read certificates but not write them, so the few DER structures a
 * TLS server certificate needs are encoded here: a leaf for one DNS name,
 * signed by the operator's CA key, with the CA's own subject as its issuer.
 */

/** How long a minted certificate is valid; a cached one is replaced a day before. */
const LEAF_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const LEAF_RENEW_BEFORE_MS = 24 * 60 * 60 * 1000;
/** Backdated so a client whose clock runs a little behind still accepts it. */
const LEAF_BACKDATE_MS = 60 * 60 * 1000;
const MAX_CACHED_HOSTS = 1000;

export interface ProxyCertificateAuthority {
  /** The CA certificate (and any chain after it), PEM, as clients install it. */
  certificatePem: string;
  /** A TLS context for `hostname`, minted on first use and then cached. */
  secureContextFor(hostname: string): SecureContext;
}

/**
 * Load the operator's CA from PEM. The certificate may be followed by the rest
 * of its chain (an intermediate under a corporate root): the first certificate
 * signs, and the whole chain is sent after each minted leaf.
 *
 * Throws when the PEM does not parse, the certificate is not a CA, or the key
 * does not belong to it.
 */
export function loadProxyCertificateAuthority(params: {
  certificatePem: string;
  privateKeyPem: string;
  now?: () => Date;
}): ProxyCertificateAuthority {
  const now = params.now ?? (() => new Date());
  const chainPem = splitPemCertificates(params.certificatePem);
  if (chainPem.length === 0) {
    throw new Error("The CA certificate holds no PEM certificate");
  }
  const caCertificate = new X509Certificate(chainPem[0]);
  if (!caCertificate.ca) {
    throw new Error(
      "The CA certificate is not a certificate authority (basicConstraints CA is not set)",
    );
  }
  const caKey = createPrivateKey(params.privateKeyPem);
  if (!caCertificate.checkPrivateKey(caKey)) {
    throw new Error("The CA private key does not match the CA certificate");
  }
  const signer = signerFor(caKey);
  const issuer = subjectOf(caCertificate.raw);
  const caNotAfter = new Date(caCertificate.validTo);

  // One key for every minted leaf: the CA's signature is what clients check.
  const leafKeys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const leafKeyPem = leafKeys.privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString();
  const leafPublicKeyDer = leafKeys.publicKey.export({
    type: "spki",
    format: "der",
  });
  const chain = chainPem.join("\n");

  const cache = new Map<string, { context: SecureContext; renewAt: number }>();

  return {
    certificatePem: `${chain}\n`,
    secureContextFor(hostname) {
      const name = hostname.toLowerCase();
      const at = now().getTime();
      const cached = cache.get(name);
      if (cached && cached.renewAt > at) return cached.context;

      const notBefore = new Date(at - LEAF_BACKDATE_MS);
      const notAfter = new Date(
        Math.min(at + LEAF_LIFETIME_MS, caNotAfter.getTime()),
      );
      const leafDer = mintLeafCertificate({
        hostname: name,
        issuer,
        publicKeyDer: leafPublicKeyDer,
        notBefore,
        notAfter,
        signer,
      });
      const context = createSecureContext({
        key: leafKeyPem,
        cert: `${toPem(leafDer)}${chain}\n`,
      });
      if (cache.size >= MAX_CACHED_HOSTS) cache.clear();
      cache.set(name, {
        context,
        renewAt: notAfter.getTime() - LEAF_RENEW_BEFORE_MS,
      });
      return context;
    },
  };
}

// ===================================================================
// Minting
// ===================================================================

interface Signer {
  /** DER AlgorithmIdentifier, as it appears in the certificate. */
  algorithm: Buffer;
  sign(data: Buffer): Buffer;
}

function signerFor(key: KeyObject): Signer {
  switch (key.asymmetricKeyType) {
    case "ec": {
      const curve = key.asymmetricKeyDetails?.namedCurve;
      const [hash, oidValue] =
        curve === "secp384r1"
          ? ["sha384", "1.2.840.10045.4.3.3"]
          : curve === "secp521r1"
            ? ["sha512", "1.2.840.10045.4.3.4"]
            : ["sha256", "1.2.840.10045.4.3.2"];
      return {
        algorithm: sequence(oid(oidValue)),
        sign: (data) => sign(hash, data, key),
      };
    }
    case "rsa":
      return {
        algorithm: sequence(oid("1.2.840.113549.1.1.11"), DER_NULL),
        sign: (data) => sign("sha256", data, key),
      };
    case "ed25519":
      return {
        algorithm: sequence(oid("1.3.101.112")),
        sign: (data) => sign(null, data, key),
      };
    default:
      throw new Error(
        `The CA key type ${key.asymmetricKeyType ?? "unknown"} is not supported; use an EC, RSA or Ed25519 key`,
      );
  }
}

/**
 * A self-signed CA with a fresh key, PEM. For tests, and for operators
 * who want to see the proxy work before they bring their own CA.
 * @public — exported so the proxy's tests mint against a real CA
 */
export function createSelfSignedCertificateAuthority(params: {
  commonName: string;
  validForDays: number;
  /** P-256 unless RSA is asked for. */
  keyType?: "ec" | "rsa";
  now?: Date;
}): { certificatePem: string; privateKeyPem: string } {
  const keys =
    params.keyType === "rsa"
      ? generateKeyPairSync("rsa", { modulusLength: 2048 })
      : generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const name = distinguishedName(params.commonName);
  const notBefore = params.now ?? new Date();
  const der = mintCertificate({
    subject: name,
    issuer: name,
    publicKeyDer: keys.publicKey.export({ type: "spki", format: "der" }),
    notBefore,
    notAfter: new Date(
      notBefore.getTime() + params.validForDays * 24 * 60 * 60 * 1000,
    ),
    signer: signerFor(keys.privateKey),
    extensions: [
      // basicConstraints: CA, no path length limit.
      extension("2.5.29.19", true, sequence(Buffer.from([0x01, 0x01, 0xff]))),
      // keyUsage: keyCertSign and cRLSign.
      extension("2.5.29.15", true, tlv(0x03, Buffer.from([0x01, 0x06]))),
    ],
  });
  return {
    certificatePem: toPem(der),
    privateKeyPem: keys.privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString(),
  };
}

function mintLeafCertificate(params: {
  hostname: string;
  issuer: Buffer;
  publicKeyDer: Buffer;
  notBefore: Date;
  notAfter: Date;
  signer: Signer;
}): Buffer {
  return mintCertificate({
    ...params,
    subject: distinguishedName(params.hostname),
    extensions: [
      // basicConstraints: not a CA.
      extension("2.5.29.19", true, sequence()),
      // keyUsage: digitalSignature.
      extension("2.5.29.15", true, tlv(0x03, Buffer.from([0x07, 0x80]))),
      // extKeyUsage: serverAuth.
      extension("2.5.29.37", false, sequence(oid("1.3.6.1.5.5.7.3.1"))),
      // subjectAltName: the one DNS name.
      extension(
        "2.5.29.17",
        false,
        sequence(tlv(0x82, Buffer.from(params.hostname, "ascii"))),
      ),
    ],
  });
}

function mintCertificate(params: {
  subject: Buffer;
  issuer: Buffer;
  publicKeyDer: Buffer;
  notBefore: Date;
  notAfter: Date;
  signer: Signer;
  extensions: Buffer[];
}): Buffer {
  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  const tbs = sequence(
    tlv(0xa0, integer(Buffer.from([2]))),
    integer(serial),
    params.signer.algorithm,
    params.issuer,
    sequence(time(params.notBefore), time(params.notAfter)),
    params.subject,
    params.publicKeyDer,
    tlv(0xa3, sequence(...params.extensions)),
  );
  return sequence(
    tbs,
    params.signer.algorithm,
    tlv(0x03, Buffer.concat([Buffer.from([0]), params.signer.sign(tbs)])),
  );
}

/** A Name with one commonName. */
function distinguishedName(commonName: string): Buffer {
  return sequence(
    tlv(0x31, sequence(oid("2.5.4.3"), tlv(0x0c, Buffer.from(commonName)))),
  );
}

function extension(id: string, critical: boolean, value: Buffer): Buffer {
  return sequence(
    oid(id),
    ...(critical ? [Buffer.from([0x01, 0x01, 0xff])] : []),
    tlv(0x04, value),
  );
}

// ===================================================================
// DER
// ===================================================================

const DER_NULL = Buffer.from([0x05, 0x00]);

function tlv(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) {
    bytes.unshift(rest % 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function sequence(...content: Buffer[]): Buffer {
  return tlv(0x30, ...content);
}

function integer(value: Buffer): Buffer {
  let bytes = value;
  while (bytes.length > 1 && bytes[0] === 0 && (bytes[1] & 0x80) === 0) {
    bytes = bytes.subarray(1);
  }
  if (bytes[0] & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return tlv(0x02, bytes);
}

function oid(dotted: string): Buffer {
  const [first, second, ...rest] = dotted.split(".").map(Number);
  const bytes = [first * 40 + second];
  for (const arc of rest) {
    const encoded = [arc & 0x7f];
    for (let value = arc >>> 7; value > 0; value >>>= 7) {
      encoded.unshift((value & 0x7f) | 0x80);
    }
    bytes.push(...encoded);
  }
  return tlv(0x06, Buffer.from(bytes));
}

/** UTCTime through 2049, GeneralizedTime after, as RFC 5280 requires. */
function time(date: Date): Buffer {
  const digits = `${date.toISOString().slice(0, 19).replace(/[-:T]/g, "")}Z`;
  return date.getUTCFullYear() < 2050
    ? tlv(0x17, Buffer.from(digits.slice(2), "ascii"))
    : tlv(0x18, Buffer.from(digits, "ascii"));
}

/** The DER-encoded subject Name of a certificate, byte for byte. */
function subjectOf(certificateDer: Buffer): Buffer {
  const certificate = readTlv(certificateDer, 0);
  const tbs = readTlv(certificateDer, certificate.contentStart);
  let offset = tbs.contentStart;
  // [0] version is optional; then serial, signature, issuer, validity, subject.
  if (certificateDer[offset] === 0xa0) {
    offset = readTlv(certificateDer, offset).end;
  }
  for (let field = 0; field < 4; field++) {
    offset = readTlv(certificateDer, offset).end;
  }
  const subject = readTlv(certificateDer, offset);
  return certificateDer.subarray(offset, subject.end);
}

function readTlv(
  buffer: Buffer,
  offset: number,
): { contentStart: number; end: number } {
  let position = offset + 1;
  const first = buffer[position++];
  let length = first;
  if (first & 0x80) {
    const count = first & 0x7f;
    length = 0;
    for (let index = 0; index < count; index++) {
      length = length * 256 + buffer[position++];
    }
  }
  if (position + length > buffer.length) {
    throw new Error("The CA certificate is not valid DER");
  }
  return { contentStart: position, end: position + length };
}

// ===================================================================
// PEM
// ===================================================================

function splitPemCertificates(pem: string): string[] {
  return (
    pem.match(
      /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g,
    ) ?? []
  );
}

function toPem(der: Buffer): string {
  const base64 = der.toString("base64").replace(/.{64}/g, "$&\n");
  return `-----BEGIN CERTIFICATE-----\n${base64.replace(/\n$/, "")}\n-----END CERTIFICATE-----\n`;
}
