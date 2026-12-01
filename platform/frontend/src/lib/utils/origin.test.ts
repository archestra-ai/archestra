import { afterEach, describe, expect, it, vi } from "vitest";
import { isSameWindowOrigin } from "./origin";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("isSameWindowOrigin", () => {
  it("matches same-origin URLs and anchors while rejecting cross-origin and opaque schemes", () => {
    const sameAnchor = document.createElement("a");
    sameAnchor.href = `${window.location.origin}/settings/roles?page=2`;

    const crossAnchor = document.createElement("a");
    crossAnchor.href = "https://attacker.example/settings/roles";

    const mailtoAnchor = document.createElement("a");
    mailtoAnchor.href = "mailto:sales@archestra.ai";

    expect(isSameWindowOrigin(sameAnchor)).toBe(true);
    expect(isSameWindowOrigin("/settings/users")).toBe(true);
    expect(isSameWindowOrigin(crossAnchor)).toBe(false);
    expect(isSameWindowOrigin(mailtoAnchor)).toBe(false);
    expect(isSameWindowOrigin("data:text/html,hello")).toBe(false);
    expect(isSameWindowOrigin("http://[invalid")).toBe(false);
  });

  it("uses the platform Origin API when available without passing Location", () => {
    const fromCalls: unknown[] = [];
    class FakeOrigin {
      readonly opaque: boolean;
      private readonly serialized: string;

      constructor(serialized: string, opaque = false) {
        this.serialized = serialized;
        this.opaque = opaque;
      }

      isSameOrigin(other: FakeOrigin): boolean {
        if (this.opaque || other.opaque) return this === other;
        return this.serialized === other.serialized;
      }

      static from(value: unknown): FakeOrigin {
        fromCalls.push(value);
        if (value === window.location) {
          throw new TypeError("Location is not supported by Origin.from");
        }
        if (value === window) {
          return new FakeOrigin(window.location.origin);
        }
        const href =
          value instanceof URL
            ? value.href
            : value instanceof HTMLAnchorElement
              ? value.href
              : String(value);
        const parsed = new URL(href);
        if (parsed.origin === "null") {
          return new FakeOrigin("null", true);
        }
        return new FakeOrigin(parsed.origin);
      }
    }

    vi.stubGlobal("Origin", FakeOrigin);

    expect(isSameWindowOrigin(`${window.location.origin}/settings/teams`)).toBe(
      true,
    );
    expect(isSameWindowOrigin("https://other.example/settings/teams")).toBe(
      false,
    );
    expect(isSameWindowOrigin("data:text/plain,hi")).toBe(false);
    expect(fromCalls).toContain(window);
    expect(fromCalls).not.toContain(window.location);
  });
});
