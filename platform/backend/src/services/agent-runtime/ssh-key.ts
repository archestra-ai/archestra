import { createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";

/**
 * An SSH private key as the egress sidecar's SSH agent takes it. The public
 * key is what a workload gets in place of the private one.
 */
export type SshKey = {
  /** `<algorithm> <base64>`, as in an authorized_keys file. */
  publicKey: string;
  /** PKCS#8 PEM. */
  privateKey: string;
};

/** Why a value is not an SSH key the sidecar can use. Never quotes the value. */
export class InvalidSshKeyError extends Error {}

/**
 * Read an unencrypted private key, in OpenSSH's own format (what ssh-keygen
 * writes) or PEM. Line breaks do not matter: a single-line field drops them
 * from a pasted key.
 */
export function parseSshPrivateKey(text: string): SshKey {
  const [, label, content] =
    /^-----BEGIN ([A-Z ]*PRIVATE KEY)-----([\s\S]+)-----END \1-----$/.exec(
      text.trim(),
    ) ?? [];
  if (!label)
    throw new InvalidSshKeyError(
      "Paste the whole private key, from its BEGIN line to its END line",
    );
  if (label.startsWith("ENCRYPTED") || content.includes("Proc-Type:"))
    throw new InvalidSshKeyError(PASSPHRASE_MESSAGE);
  const body = content.replace(/\s+/g, "");
  let key: KeyObject;
  try {
    key =
      label === "OPENSSH PRIVATE KEY"
        ? readOpenSshKey(Buffer.from(body, "base64"))
        : createPrivateKey(
            [
              `-----BEGIN ${label}-----`,
              ...(body.match(/.{1,64}/g) ?? []),
              `-----END ${label}-----`,
            ].join("\n"),
          );
  } catch (error) {
    if (error instanceof InvalidSshKeyError) throw error;
    // Never the parser's own message, which may describe the key.
    throw new InvalidSshKeyError("This private key could not be read");
  }
  return {
    publicKey: publicKeyLine(key),
    privateKey: key.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

// ===================== Internals =====================

const OPENSSH_MAGIC = "openssh-key-v1\0";
const PASSPHRASE_MESSAGE =
  "This private key has a passphrase. Use a key without one: runs cannot type it";
const UNSUPPORTED_MESSAGE =
  "Use an Ed25519, ECDSA, or RSA key of at least 2048 bits";
const MIN_RSA_BITS = 2048;

/** SSH's names for the ECDSA curves, by JWK name, with coordinate sizes. */
const CURVES: Record<string, { name: string; bytes: number }> = {
  "P-256": { name: "nistp256", bytes: 32 },
  "P-384": { name: "nistp384", bytes: 48 },
  "P-521": { name: "nistp521", bytes: 66 },
};

/** Node reads every private key format but OpenSSH's (PROTOCOL.key). */
function readOpenSshKey(encoded: Buffer): KeyObject {
  const outer = new SshReader(encoded);
  if (outer.take(OPENSSH_MAGIC.length).toString("latin1") !== OPENSSH_MAGIC)
    throw new Error("not an OpenSSH private key");
  if (outer.string().toString() !== "none")
    throw new InvalidSshKeyError(PASSPHRASE_MESSAGE);
  outer.string(); // key derivation function
  outer.string(); // its options
  if (outer.uint32() !== 1) throw new Error("expected one key");
  outer.string(); // public key
  const reader = new SshReader(outer.string());
  const [check, repeated] = [reader.uint32(), reader.uint32()];
  if (check !== repeated) throw new Error("check mismatch");
  const algorithm = reader.string().toString();
  if (algorithm === "ssh-ed25519") {
    const x = reader.string();
    // The seed, followed by the public key again.
    const d = reader.string().subarray(0, 32);
    return fromJwk({ kty: "OKP", crv: "Ed25519", x: b64(x), d: b64(d) });
  }
  if (algorithm === "ssh-rsa") {
    const [n, e, d, qi, p, q] = Array.from({ length: 6 }, () =>
      reader.string(),
    );
    const dInt = toBigInt(d);
    return fromJwk({
      kty: "RSA",
      n: b64(unsigned(n)),
      e: b64(unsigned(e)),
      d: b64(unsigned(d)),
      p: b64(unsigned(p)),
      q: b64(unsigned(q)),
      qi: b64(unsigned(qi)),
      dp: b64(fromBigInt(dInt % (toBigInt(p) - 1n))),
      dq: b64(fromBigInt(dInt % (toBigInt(q) - 1n))),
    });
  }
  const curve = Object.entries(CURVES).find(
    ([, { name }]) => algorithm === `ecdsa-sha2-${name}`,
  );
  if (!curve) throw new InvalidSshKeyError(UNSUPPORTED_MESSAGE);
  const [crv, { bytes }] = curve;
  reader.string(); // curve name again
  const point = reader.string(); // 0x04, x, y
  const d = unsigned(reader.string());
  return fromJwk({
    kty: "EC",
    crv,
    x: b64(point.subarray(1, 1 + bytes)),
    y: b64(point.subarray(1 + bytes)),
    d: b64(Buffer.concat([Buffer.alloc(bytes - d.length), d])),
  });
}

function publicKeyLine(privateKey: KeyObject): string {
  const jwk = createPublicKey(privateKey).export({ format: "jwk" });
  const field = (value: string | undefined) =>
    Buffer.from(value ?? "", "base64url");
  const line = (algorithm: string, ...parts: Buffer[]) =>
    `${algorithm} ${Buffer.concat(
      [Buffer.from(algorithm), ...parts].map(sshString),
    ).toString("base64")}`;
  if (jwk.kty === "OKP" && jwk.crv === "Ed25519")
    return line("ssh-ed25519", field(jwk.x));
  if (jwk.kty === "RSA") {
    if ((privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS)
      throw new InvalidSshKeyError(UNSUPPORTED_MESSAGE);
    return line("ssh-rsa", signed(field(jwk.e)), signed(field(jwk.n)));
  }
  const curve = jwk.kty === "EC" ? CURVES[jwk.crv ?? ""] : undefined;
  if (!curve) throw new InvalidSshKeyError(UNSUPPORTED_MESSAGE);
  return line(
    `ecdsa-sha2-${curve.name}`,
    Buffer.from(curve.name),
    Buffer.concat([Buffer.from([4]), field(jwk.x), field(jwk.y)]),
  );
}

/** Reads the SSH wire format. */
class SshReader {
  private offset = 0;

  constructor(private readonly buffer: Buffer) {}

  take(length: number): Buffer {
    if (this.offset + length > this.buffer.length)
      throw new Error("truncated key");
    this.offset += length;
    return this.buffer.subarray(this.offset - length, this.offset);
  }

  uint32(): number {
    return this.take(4).readUInt32BE(0);
  }

  string(): Buffer {
    return this.take(this.uint32());
  }
}

function sshString(value: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(value.length);
  return Buffer.concat([length, value]);
}

/** An SSH integer without its leading zeros. */
function unsigned(value: Buffer): Buffer {
  const start = value.findIndex((byte) => byte !== 0);
  return start < 0 ? Buffer.alloc(0) : value.subarray(start);
}

/** A positive integer as SSH writes it: a leading zero before a high bit. */
function signed(value: Buffer): Buffer {
  const bytes = unsigned(value);
  return bytes[0] & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes;
}

function toBigInt(value: Buffer): bigint {
  return BigInt(`0x${value.toString("hex")}`);
}

function fromBigInt(value: bigint): Buffer {
  const hex = value.toString(16);
  return Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex");
}

function b64(value: Buffer): string {
  return value.toString("base64url");
}

function fromJwk(key: Record<string, string>): KeyObject {
  return createPrivateKey({ key, format: "jwk" });
}
