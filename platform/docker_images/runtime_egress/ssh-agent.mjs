// The sidecar's SSH agent: signs in to SSH servers with a workload's SSH keys,
// which the workload itself never holds.
//
// It speaks the ssh-agent protocol (draft-ietf-sshm-ssh-agent) on a Unix
// socket the workload's SSH_AUTH_SOCK names, and answers two requests: list
// the public keys, and sign. It signs only an SSH sign-in (RFC 4252 section
// 7) made with that same key. The signature covers the session identifier,
// which both ends derive from their own key exchange, so the server it was
// made for cannot use it to sign in anywhere else. Anything else a key can
// sign (a git commit, a file) is refused, as is every request that would add,
// remove or read a key.

import { createPrivateKey, sign } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { createServer } from "node:net";

const REQUEST_IDENTITIES = 11;
const IDENTITIES_ANSWER = 12;
const SIGN_REQUEST = 13;
const SIGN_RESPONSE = 14;
const FAILURE = 5;
const RSA_SHA2_256 = 2;
const RSA_SHA2_512 = 4;
const USERAUTH_REQUEST = 50;
// A sign request holds a public key and a sign-in request: a few kilobytes.
const MAX_MESSAGE_BYTES = 64 * 1024;
// The sidecar also serves the run's proxy, so clients of the agent must not be
// able to use up its memory.
const MAX_CONNECTIONS = 64;
const IDLE_TIMEOUT_MS = 120_000;

const ECDSA_DIGESTS = {
  "ecdsa-sha2-nistp256": "sha256",
  "ecdsa-sha2-nistp384": "sha384",
  "ecdsa-sha2-nistp521": "sha512",
};

/** Reads the SSH wire format; throws on a truncated value. */
class Reader {
  constructor(buffer) {
    this.buffer = buffer;
    this.offset = 0;
  }
  take(length) {
    if (this.offset + length > this.buffer.length) throw new Error("truncated SSH message");
    this.offset += length;
    return this.buffer.subarray(this.offset - length, this.offset);
  }
  byte() {
    return this.take(1)[0];
  }
  uint32() {
    return this.take(4).readUInt32BE(0);
  }
  string() {
    return this.take(this.uint32());
  }
  get done() {
    return this.offset === this.buffer.length;
  }
}

function uint32(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
}

function sshString(value) {
  const bytes = Buffer.from(value);
  return Buffer.concat([uint32(bytes.length), bytes]);
}

/** An unsigned big-endian integer as an SSH mpint. */
function mpint(bytes) {
  let start = 0;
  while (start < bytes.length && bytes[start] === 0) start += 1;
  const trimmed = bytes.subarray(start);
  return sshString(trimmed[0] & 0x80 ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed);
}

/** The wire form of an `<algorithm> <base64>` public key line. */
function publicKeyBlob(line) {
  return Buffer.from(line.split(" ")[1], "base64");
}

/** Whether `data` is a sign-in request made with the key `blob`. */
function isSignIn(data, blob) {
  try {
    return readsAsSignIn(new Reader(data), blob);
  } catch {
    // Something else a key can sign, which does not read as a sign-in.
    return false;
  }
}

function readsAsSignIn(reader, blob) {
  reader.string(); // session identifier
  if (reader.byte() !== USERAUTH_REQUEST) return false;
  reader.string(); // user name
  if (reader.string().toString() !== "ssh-connection") return false;
  const method = reader.string().toString();
  if (method !== "publickey" && method !== "publickey-hostbound-v00@openssh.com") return false;
  if (reader.byte() !== 1) return false;
  reader.string(); // signature algorithm
  if (!reader.string().equals(blob)) return false;
  if (method !== "publickey") reader.string(); // server host key
  return reader.done;
}

/** The signature blob for `data`, or null for an algorithm the agent refuses. */
function signature(privateKey, algorithm, data, flags) {
  const key = createPrivateKey(privateKey);
  if (algorithm === "ssh-ed25519")
    return Buffer.concat([sshString(algorithm), sshString(sign(null, data, key))]);
  const digest = ECDSA_DIGESTS[algorithm];
  if (digest) {
    const raw = sign(digest, data, { key, dsaEncoding: "ieee-p1363" });
    const half = raw.length / 2;
    return Buffer.concat([
      sshString(algorithm),
      sshString(Buffer.concat([mpint(raw.subarray(0, half)), mpint(raw.subarray(half))])),
    ]);
  }
  // Without a SHA-2 flag the client asks for ssh-rsa with SHA-1.
  if (algorithm === "ssh-rsa" && flags & RSA_SHA2_512)
    return Buffer.concat([sshString("rsa-sha2-512"), sshString(sign("sha512", data, key))]);
  if (algorithm === "ssh-rsa" && flags & RSA_SHA2_256)
    return Buffer.concat([sshString("rsa-sha2-256"), sshString(sign("sha256", data, key))]);
  return null;
}

/** Answer one agent request with `keys`, a list of `[public key line, private key PEM]`. */
export function answerAgentRequest(message, keys) {
  const refused = Buffer.from([FAILURE]);
  const reader = new Reader(message);
  const type = reader.byte();
  if (type === REQUEST_IDENTITIES)
    return Buffer.concat([
      Buffer.from([IDENTITIES_ANSWER]),
      uint32(keys.length),
      ...keys.flatMap(([line]) => [sshString(publicKeyBlob(line)), sshString("")]),
    ]);
  if (type !== SIGN_REQUEST) return refused;
  const blob = reader.string();
  const data = reader.string();
  const flags = reader.uint32();
  const found = keys.find(([line]) => publicKeyBlob(line).equals(blob));
  if (!found || !isSignIn(data, blob)) return refused;
  const signed = signature(found[1], found[0].split(" ")[0], data, flags);
  return signed ? Buffer.concat([Buffer.from([SIGN_RESPONSE]), sshString(signed)]) : refused;
}

/**
 * Serve the agent on `socketPath`. `readKeys` is asked on every request, so a
 * released turn's keys stop signing at once.
 */
export function serveSshAgent({ socketPath, readKeys, onError }) {
  // A socket an earlier start of this container left behind.
  rmSync(socketPath, { force: true });
  const server = createServer((socket) => {
    let pending = Buffer.alloc(0);
    socket.setTimeout(IDLE_TIMEOUT_MS, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    const answerPending = () => {
      while (pending.length >= 4) {
        const length = pending.readUInt32BE(0);
        if (length === 0 || length > MAX_MESSAGE_BYTES) return socket.destroy();
        if (pending.length < 4 + length) return;
        const message = pending.subarray(4, 4 + length);
        pending = pending.subarray(4 + length);
        let answer;
        try {
          answer = answerAgentRequest(message, readKeys());
        } catch (error) {
          onError(error);
          answer = Buffer.from([FAILURE]);
        }
        // A client that does not read its answers gets no more of them.
        if (!socket.write(sshString(answer))) {
          socket.pause();
          socket.once("drain", () => {
            socket.resume();
            answerPending();
          });
          return;
        }
      }
    };
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      answerPending();
    });
  });
  server.maxConnections = MAX_CONNECTIONS;
  server.on("error", onError);
  server.listen(socketPath, () => {
    // The workload runs as another user; only this Pod mounts the directory.
    chmodSync(socketPath, 0o666);
  });
  return server;
}
