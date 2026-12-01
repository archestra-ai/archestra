// @vitest-environment node
import { describe, expect, it } from "vitest";
import { webhookAddressProblem } from "./webhook-address";

describe("webhookAddressProblem", () => {
  it.each([
    "http://127.0.0.1:3000/api/webhooks/chatops/ms-teams",
    "http://localhost:3000/api/webhooks/chatops/slack",
    "https://localhost/api/webhooks/chatops/jira/1",
    "https://app.localhost/hook",
    "http://10.0.4.12/hook",
    "https://172.20.0.5/hook",
    "https://192.168.1.20:8443/hook",
    "http://169.254.10.1/hook",
    "http://[::1]:3000/hook",
    "https://[fd12:3456::1]/hook",
    "https://[fe80::1]/hook",
    "https://archestra/hook",
    "https://archestra.internal/hook",
    "https://printer.local/hook",
  ])("reports %s as local, whatever its scheme", (address) => {
    expect(webhookAddressProblem(address)).toBe("local");
  });

  it("reports a public host without HTTPS", () => {
    expect(webhookAddressProblem("http://archestra.example.com/hook")).toBe(
      "not-https",
    );
  });

  it.each([
    "https://archestra.example.com/api/webhooks/chatops/ms-teams",
    "https://my-tunnel.ngrok-free.app/hook",
    // Public ranges that only look like private ones.
    "https://172.32.0.1/hook",
    "https://11.0.0.1/hook",
    "https://[2001:db8::1]/hook",
  ])("has nothing to say about %s", (address) => {
    expect(webhookAddressProblem(address)).toBeNull();
  });

  it("does not warn about an address that is not there yet", () => {
    expect(webhookAddressProblem("")).toBeNull();
    expect(webhookAddressProblem("/api/webhooks/chatops/slack")).toBeNull();
  });
});
