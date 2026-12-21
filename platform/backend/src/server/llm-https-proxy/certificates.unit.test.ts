import {
  createPrivateKey,
  generateKeyPairSync,
  X509Certificate,
} from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { connect, createServer } from "node:tls";
import { afterEach, describe, expect, test } from "vitest";
import {
  createSelfSignedCertificateAuthority,
  loadProxyCertificateAuthority,
} from "./certificates";

const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length) closers.pop()?.();
});

describe("createSelfSignedCertificateAuthority", () => {
  test("is a CA that signed itself", () => {
    const ca = createSelfSignedCertificateAuthority({
      commonName: "Test CA",
      validForDays: 30,
    });
    const certificate = new X509Certificate(ca.certificatePem);
    expect(certificate.ca).toBe(true);
    expect(certificate.subject).toBe("CN=Test CA");
    expect(certificate.verify(certificate.publicKey)).toBe(true);
    expect(
      certificate.checkPrivateKey(createPrivateKey(ca.privateKeyPem)),
    ).toBe(true);
  });
});

describe("loadProxyCertificateAuthority", () => {
  const ca = createSelfSignedCertificateAuthority({
    commonName: "Archestra Test CA",
    validForDays: 30,
  });

  test("refuses a key that is not the CA's", () => {
    const other = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    expect(() =>
      loadProxyCertificateAuthority({
        certificatePem: ca.certificatePem,
        privateKeyPem: other.privateKey
          .export({ type: "pkcs8", format: "pem" })
          .toString(),
      }),
    ).toThrow(/does not match/);
  });

  test("refuses PEM without a certificate", () => {
    expect(() =>
      loadProxyCertificateAuthority({
        certificatePem: "not a certificate",
        privateKeyPem: ca.privateKeyPem,
      }),
    ).toThrow(/no PEM certificate/);
  });

  test("a minted certificate passes a TLS client that trusts only the CA", async () => {
    const authority = loadProxyCertificateAuthority({
      certificatePem: ca.certificatePem,
      privateKeyPem: ca.privateKeyPem,
    });
    const server = createServer(
      {
        SNICallback: (_name, callback) =>
          callback(null, authority.secureContextFor("api.anthropic.com")),
      },
      (socket) => socket.end("ok"),
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    closers.push(() => server.close());

    const client = connect({
      host: "127.0.0.1",
      port: (server.address() as AddressInfo).port,
      servername: "api.anthropic.com",
      ca: authority.certificatePem,
    });
    closers.push(() => client.destroy());
    await once(client, "secureConnect");
    const peer = client.getPeerX509Certificate();
    expect(peer?.subjectAltName).toBe("DNS:api.anthropic.com");
    expect(peer?.issuer).toBe("CN=Archestra Test CA");
    expect(peer?.verify(new X509Certificate(ca.certificatePem).publicKey)).toBe(
      true,
    );
    expect(peer?.checkHost("api.anthropic.com")).toBe("api.anthropic.com");
    expect(peer?.checkHost("evil.example")).toBeUndefined();
  });

  test("a TLS client refuses a minted certificate for another name", async () => {
    const authority = loadProxyCertificateAuthority({
      certificatePem: ca.certificatePem,
      privateKeyPem: ca.privateKeyPem,
    });
    const server = createServer(
      {
        SNICallback: (_name, callback) =>
          callback(null, authority.secureContextFor("api.anthropic.com")),
      },
      (socket) => socket.end("ok"),
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    closers.push(() => server.close());

    const client = connect({
      host: "127.0.0.1",
      port: (server.address() as AddressInfo).port,
      servername: "other.example",
      ca: authority.certificatePem,
    });
    closers.push(() => client.destroy());
    const [error] = await once(client, "error");
    expect((error as NodeJS.ErrnoException).code).toBe(
      "ERR_TLS_CERT_ALTNAME_INVALID",
    );
  });

  test("mints a certificate once per host and renews it a day before it expires", () => {
    let now = new Date("2026-12-01T00:00:00Z");
    const authority = loadProxyCertificateAuthority({
      certificatePem: ca.certificatePem,
      privateKeyPem: ca.privateKeyPem,
      now: () => now,
    });
    const first = authority.secureContextFor("api.anthropic.com");
    expect(authority.secureContextFor("API.ANTHROPIC.COM")).toBe(first);
    now = new Date("2026-12-06T23:00:00Z");
    expect(authority.secureContextFor("api.anthropic.com")).toBe(first);
    now = new Date("2026-12-07T01:00:00Z");
    expect(authority.secureContextFor("api.anthropic.com")).not.toBe(first);
  });

  test("signs with an RSA CA as well", async () => {
    const rsa = createSelfSignedCertificateAuthority({
      commonName: "RSA Test CA",
      validForDays: 30,
      keyType: "rsa",
    });
    const authority = loadProxyCertificateAuthority({
      certificatePem: rsa.certificatePem,
      privateKeyPem: rsa.privateKeyPem,
    });
    const server = createServer(
      {
        SNICallback: (_name, callback) =>
          callback(null, authority.secureContextFor("api.anthropic.com")),
      },
      (socket) => socket.end("ok"),
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    closers.push(() => server.close());
    const client = connect({
      host: "127.0.0.1",
      port: (server.address() as AddressInfo).port,
      servername: "api.anthropic.com",
      ca: authority.certificatePem,
    });
    closers.push(() => client.destroy());
    await once(client, "secureConnect");
    expect(client.getPeerX509Certificate()?.issuer).toBe("CN=RSA Test CA");
  });
});
