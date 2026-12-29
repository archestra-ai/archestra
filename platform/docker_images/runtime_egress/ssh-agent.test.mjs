import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, statSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseBundle } from "./egress.mjs";
import { answerAgentRequest, serveSshAgent } from "./ssh-agent.mjs";

const uint32 = (value) => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
};
const string = (value) => Buffer.concat([uint32(Buffer.from(value).length), Buffer.from(value)]);
const readStrings = (buffer) => {
  const parts = [];
  for (let offset = 0; offset < buffer.length; ) {
    const length = buffer.readUInt32BE(offset);
    parts.push(buffer.subarray(offset + 4, offset + 4 + length));
    offset += 4 + length;
  }
  return parts;
};

function testKey(algorithm, type, options, blobParts) {
  const { privateKey } = generateKeyPairSync(type, options);
  const jwk = createPublicKey(privateKey).export({ format: "jwk" });
  const blob = Buffer.concat([string(algorithm), ...blobParts(jwk).map(string)]);
  return {
    blob,
    publicKey: createPublicKey(privateKey),
    entry: [`${algorithm} ${blob.toString("base64")}`, privateKey.export({ type: "pkcs8", format: "pem" })],
  };
}
const bytes = (value) => Buffer.from(value, "base64url");
const ed25519 = testKey("ssh-ed25519", "ed25519", {}, (jwk) => [bytes(jwk.x)]);
const rsa = testKey("ssh-rsa", "rsa", { modulusLength: 2048 }, (jwk) => [
  bytes(jwk.e),
  Buffer.concat([Buffer.from([0]), bytes(jwk.n)]),
]);
const ecdsa = testKey("ecdsa-sha2-nistp256", "ec", { namedCurve: "P-256" }, (jwk) => [
  Buffer.from("nistp256"),
  Buffer.concat([Buffer.from([4]), bytes(jwk.x), bytes(jwk.y)]),
]);

const signIn = (blob, { service = "ssh-connection", method = "publickey", tail = [] } = {}) =>
  Buffer.concat([
    string("session-id"),
    Buffer.from([50]),
    string("git"),
    string(service),
    string(method),
    Buffer.from([1]),
    string("algorithm"),
    string(blob),
    ...tail,
  ]);
const signRequest = (blob, data, flags = 0) =>
  Buffer.concat([Buffer.from([13]), string(blob), string(data), uint32(flags)]);
const signatureOf = (answer) => {
  assert.equal(answer[0], 14);
  const [signed] = readStrings(answer.subarray(1));
  const [algorithm, signature] = readStrings(signed);
  return { algorithm: algorithm.toString(), signature };
};

test("lists the public keys", () => {
  const answer = answerAgentRequest(Buffer.from([11]), [ed25519.entry, rsa.entry]);
  assert.equal(answer[0], 12);
  assert.equal(answer.readUInt32BE(1), 2);
  const [first, , second] = readStrings(answer.subarray(5));
  assert.deepEqual([first, second], [ed25519.blob, rsa.blob]);
});

test("signs a sign-in with each key type", () => {
  const keys = [ed25519.entry, rsa.entry, ecdsa.entry];
  const ask = (key, flags) => signatureOf(answerAgentRequest(signRequest(key.blob, signIn(key.blob), flags), keys));

  const ed = ask(ed25519, 0);
  assert.equal(ed.algorithm, "ssh-ed25519");
  assert.ok(verify(null, signIn(ed25519.blob), ed25519.publicKey, ed.signature));

  for (const [flags, algorithm, digest] of [
    [2, "rsa-sha2-256", "sha256"],
    [4, "rsa-sha2-512", "sha512"],
  ]) {
    const signed = ask(rsa, flags);
    assert.equal(signed.algorithm, algorithm);
    assert.ok(verify(digest, signIn(rsa.blob), rsa.publicKey, signed.signature));
  }

  const ec = ask(ecdsa, 0);
  assert.equal(ec.algorithm, "ecdsa-sha2-nistp256");
  const raw = Buffer.concat(
    readStrings(ec.signature).map((part) => {
      const trimmed = part[0] === 0 ? part.subarray(1) : part;
      return Buffer.concat([Buffer.alloc(32 - trimmed.length), trimmed]);
    }),
  );
  assert.ok(verify("sha256", signIn(ecdsa.blob), { key: ecdsa.publicKey, dsaEncoding: "ieee-p1363" }, raw));
});

test("signs a sign-in bound to the server's host key", () => {
  const data = signIn(ed25519.blob, { method: "publickey-hostbound-v00@openssh.com", tail: [string("host key")] });
  assert.equal(answerAgentRequest(signRequest(ed25519.blob, data), [ed25519.entry])[0], 14);
});

test("refuses everything but a sign-in with a key it holds", () => {
  const refused = (message, keys = [ed25519.entry, rsa.entry]) =>
    assert.deepEqual([...answerAgentRequest(message, keys)], [5]);
  // A git commit or file signature (ssh-keygen -Y sign).
  refused(signRequest(ed25519.blob, Buffer.concat([Buffer.from("SSHSIG"), string("git"), string("")])));
  refused(signRequest(ed25519.blob, signIn(rsa.blob)));
  refused(signRequest(ed25519.blob, signIn(ed25519.blob, { service: "other" })));
  refused(signRequest(ed25519.blob, signIn(ed25519.blob, { tail: [string("more")] })));
  refused(signRequest(ecdsa.blob, signIn(ecdsa.blob)));
  // RSA with SHA-1.
  refused(signRequest(rsa.blob, signIn(rsa.blob), 0));
  // Add a key, remove all keys, an extension.
  for (const type of [17, 19, 27]) refused(Buffer.from([type]));
  // A released turn holds no keys.
  refused(signRequest(ed25519.blob, signIn(ed25519.blob)), []);
});

test("answers on the socket, across split messages, and after a restart", async () => {
  const socketPath = join(mkdtempSync(join(tmpdir(), "ssh-agent-")), "agent.sock");
  const errors = [];
  const options = { socketPath, readKeys: () => [ed25519.entry], onError: (error) => errors.push(error) };
  const start = async () => {
    const server = serveSshAgent(options);
    await new Promise((resolve) => server.once("listening", resolve));
    return server;
  };
  const first = await start();
  const server = await start(); // the path the first left behind
  assert.equal(statSync(socketPath).mode & 0o777, 0o666);

  const ask = (...chunks) =>
    new Promise((resolve, reject) => {
      const socket = connect(socketPath);
      const received = [];
      socket.on("error", reject);
      socket.on("data", (chunk) => {
        received.push(chunk);
        const all = Buffer.concat(received);
        if (all.length >= 4 && all.length >= 4 + all.readUInt32BE(0)) socket.end();
      });
      socket.on("close", () => resolve(Buffer.concat(received)));
      (async () => {
        for (const chunk of chunks) {
          socket.write(chunk);
          await new Promise((next) => setTimeout(next, 20));
        }
      })();
    });
  const framed = string(signRequest(ed25519.blob, signIn(ed25519.blob)));
  assert.equal((await ask(framed.subarray(0, 2), framed.subarray(2, 30), framed.subarray(30)))[4], 14);
  // A truncated request is refused; an oversized one closes the connection.
  assert.equal((await ask(string(Buffer.from([13, 0, 0]))))[4], 5);
  assert.equal(errors.length, 1);
  assert.equal((await ask(uint32(1024 * 1024))).length, 0);
  first.close();
  server.close();
});

test("answers every request of a client that reads slowly, and caps its clients", async () => {
  const socketPath = join(mkdtempSync(join(tmpdir(), "ssh-agent-")), "agent.sock");
  const server = serveSshAgent({ socketPath, readKeys: () => [rsa.entry], onError: assert.fail });
  await new Promise((resolve) => server.once("listening", resolve));
  assert.ok(server.maxConnections <= 64);
  const count = 10_000;
  const answerLength = string(answerAgentRequest(Buffer.from([11]), [rsa.entry])).length;
  const socket = connect(socketPath);
  socket.pause();
  socket.write(Buffer.concat(Array(count).fill(string(Buffer.from([11])))));
  await new Promise((next) => setTimeout(next, 100));
  let received = 0;
  await new Promise((resolve) => {
    socket.on("data", (chunk) => {
      received += chunk.length;
      if (received >= count * answerLength) resolve();
    });
    socket.resume();
  });
  assert.equal(received, count * answerLength);
  socket.destroy();
  server.close();
});

test("a bundle's SSH keys are checked", () => {
  const bundle = (sshKeys) => JSON.stringify({ taskId: "t", replacements: [], sshKeys });
  assert.deepEqual(parseBundle(bundle([ed25519.entry])).sshKeys, [ed25519.entry]);
  for (const bad of ["x", [["ssh-ed25519 AAAA"]], [["not a key!", ed25519.entry[1]]], [[ed25519.entry[0], "secret"]]])
    assert.throws(() => parseBundle(bundle(bad)), (error) => /sshKeys/.test(error.message) && !/secret/.test(error.message));
});
