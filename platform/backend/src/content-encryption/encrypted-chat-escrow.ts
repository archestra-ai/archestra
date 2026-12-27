import {
  createCipheriv,
  createHash,
  createPublicKey,
  constants as cryptoConstants,
  encapsulate,
  hkdfSync,
  type KeyObject,
  publicEncrypt,
  randomBytes,
} from "node:crypto";
import config from "@/config";
import logger from "@/logging";
import type { EncryptedChatEscrowBlob } from "@/types";

/**
 * Key escrow for encrypted chats: at conversation creation the browser-held
 * DEK is wrapped to an operator-configured public key
 * (ARCHESTRA_ENCRYPTED_CHAT_ESCROW_PUBLIC_KEY) whose private half is held
 * offline by the customer's security team. Recovering content is an explicit
 * break-glass procedure, not something the platform can do alone.
 *
 * Escrow is what ENABLES encrypted chats: without it, a conversation's audit
 * trail (LLM interactions, MCP tool calls, chat errors, replay payloads) would be encrypted under a key no one but that one browser
 * holds, which is unrecoverable rather than merely private — the opposite of
 * what an auditable deployment needs. So encrypted-chat is unavailable until an
 * escrow key is configured.
 *
 * The wrapped key is stored inline on the conversation row. That is safe by
 * construction rather than by access control: unwrapping needs the offline
 * private half, so a database dump yields ciphertext under two separate keys
 * and opens neither. There is deliberately no choice of where it goes — a
 * second location would guard only against compromise of the offline private
 * key, at the cost of a store the platform cannot read back to verify.
 *
 * Two key types are accepted, and the blob version follows the key:
 * - RSA (>= 2048 bits) → v1, RSA-OAEP-256. A database copied today could be
 *   opened by a future quantum computer ("harvest now, decrypt later").
 * - ML-KEM-1024 (CNSA 2.0) → v2, quantum-resistant. Recovery, given the
 *   offline ML-KEM-1024 private key:
 *     sharedKey = ML-KEM-1024.Decapsulate(privateKey, kemCiphertext)
 *     kek = HKDF-SHA-384(ikm = sharedKey, salt = empty,
 *                        info = ESCROW_V2_HKDF_INFO_PREFIX + escrowKeyFingerprint,
 *                        length = 32)
 *     dek = AES-256-GCM.Decrypt(kek, iv, wrappedDek, tag, aad = none)
 */

/**
 * True when a usable escrow key is configured. This is the encrypted-chat
 * enablement gate — see {@link isEncryptedChatEnabled}.
 */
export function isEncryptedChatEscrowConfigured(): boolean {
  return escrowKeyOrNull() !== null;
}

/**
 * Boot-time validation, mirroring the content-encryption guard's posture: an
 * operator who configured escrow must never silently run with it ignored
 * because of a bad PEM, an undersized key, or an unsupported key type.
 */
export function verifyEncryptedChatConfig(): void {
  const pem = config.encryptedChat.escrowPublicKey;
  if (!pem) return;
  // Throws with the parse/size/type problem named.
  const key = loadEscrowKey(pem);
  if (key.asymmetricKeyType === "rsa") {
    logger.warn(
      "ARCHESTRA_ENCRYPTED_CHAT_ESCROW_PUBLIC_KEY is an RSA key, which is not quantum-resistant. Use an ML-KEM-1024 key for new encrypted chats.",
    );
  }
}

/**
 * Wrap a DEK to the escrow public key. The blob is versioned so the offline
 * recovery procedure is unambiguous; see the module comment for both
 * contracts.
 * @public — exported so tests can pin the exact offline recovery contract
 */
export function wrapEncryptedChatDek(dek: Buffer): EncryptedChatEscrowBlob {
  const key = escrowKeyOrNull();
  if (!key) {
    throw new Error(
      "encrypted chat escrow public key is not configured — this is a bug in the " +
        "enablement gating",
    );
  }
  const fingerprint = escrowKeyFingerprint(key);
  if (key.asymmetricKeyType === "ml-kem-1024") {
    return wrapWithMlKem(key, fingerprint, dek);
  }
  return wrapWithRsaOaep(key, fingerprint, dek);
}

/**
 * HKDF `info` prefix for v2 blobs; the escrow key fingerprint is appended.
 * @public — part of the offline recovery contract, pinned by tests
 */
export const ESCROW_V2_HKDF_INFO_PREFIX = "archestra encrypted-chat escrow v2 ";

// === Internal ===

const MIN_ESCROW_MODULUS_BITS = 2048;

function wrapWithRsaOaep(
  key: KeyObject,
  fingerprint: string,
  dek: Buffer,
): EncryptedChatEscrowBlob {
  // EXPLICIT sha256 — Node's default OAEP hash is SHA-1.
  const wrapped = publicEncrypt(
    {
      key,
      padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    dek,
  );
  return {
    v: 1,
    alg: "RSA-OAEP-256",
    escrowKeyFingerprint: fingerprint,
    wrappedDek: wrapped.toString("base64"),
  };
}

function wrapWithMlKem(
  key: KeyObject,
  fingerprint: string,
  dek: Buffer,
): EncryptedChatEscrowBlob {
  const { sharedKey, ciphertext } = encapsulate(key);
  const kek = Buffer.from(
    hkdfSync(
      "sha384",
      sharedKey,
      Buffer.alloc(0),
      ESCROW_V2_HKDF_INFO_PREFIX + fingerprint,
      32,
    ),
  );
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", kek, iv);
  const wrapped = Buffer.concat([cipher.update(dek), cipher.final()]);
  return {
    v: 2,
    alg: "ML-KEM-1024+HKDF-SHA384+A256GCM",
    escrowKeyFingerprint: fingerprint,
    kemCiphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    wrappedDek: wrapped.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

/**
 * Parses the configured PEM once and re-parses only when it changes. Keyed on
 * the PEM itself rather than a boolean, so a config change (or a test mutating
 * the value between cases) is picked up instead of serving a stale key.
 */
class EscrowKeyCache {
  private key: KeyObject | null = null;
  private pem: string | null = null;

  resolve(): KeyObject | null {
    const pem = config.encryptedChat.escrowPublicKey;
    if (!pem) return null;
    if (this.key && this.pem === pem) return this.key;
    try {
      this.key = loadEscrowKey(pem);
      this.pem = pem;
      return this.key;
    } catch {
      // Invalid key: the boot guard rejects this at startup; treat escrow
      // as unconfigured rather than half-working if it is somehow reached.
      return null;
    }
  }
}

const escrowKeyCache = new EscrowKeyCache();

function escrowKeyOrNull(): KeyObject | null {
  return escrowKeyCache.resolve();
}

function loadEscrowKey(pem: string): KeyObject {
  // Tolerate env-var PEMs with literal "\n" sequences.
  const normalized = pem.includes("-----")
    ? pem.replace(/\\n/g, "\n")
    : Buffer.from(pem, "base64").toString("utf8");
  const key = createPublicKey(normalized);
  if (key.asymmetricKeyType === "ml-kem-1024") return key;
  if (key.asymmetricKeyType !== "rsa") {
    throw new Error(
      "ARCHESTRA_ENCRYPTED_CHAT_ESCROW_PUBLIC_KEY must be an RSA or ML-KEM-1024 " +
        `public key (got ${key.asymmetricKeyType})`,
    );
  }
  const modulusBits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (modulusBits < MIN_ESCROW_MODULUS_BITS) {
    throw new Error(
      `ARCHESTRA_ENCRYPTED_CHAT_ESCROW_PUBLIC_KEY must be at least ` +
        `${MIN_ESCROW_MODULUS_BITS} bits (got ${modulusBits})`,
    );
  }
  return key;
}

function escrowKeyFingerprint(key: KeyObject): string {
  const der = key.export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex").slice(0, 16);
}
