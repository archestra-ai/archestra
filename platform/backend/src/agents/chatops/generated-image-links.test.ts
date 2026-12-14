import { describe, expect, test } from "vitest";
import {
  generatedImageUrl,
  readGeneratedImageToken,
} from "./generated-image-links";

const claims = {
  fileId: "6f0b7c1e-8a33-4c4b-9d4b-0c6f0f9d2f11",
  organizationId: "org-1",
  userId: "user-1",
};

function tokenOf(url: string): string {
  return url.split("/").at(-1) ?? "";
}

describe("generated image links", () => {
  test("a link names its one image and its owner, under the Teams webhook path", () => {
    const url = generatedImageUrl(claims);
    expect(url).toContain("/api/webhooks/chatops/ms-teams/images/");
    expect(readGeneratedImageToken(tokenOf(url ?? ""))).toEqual(claims);
  });

  test("a changed or expired link serves nothing", () => {
    const now = Date.now();
    const token = tokenOf(generatedImageUrl(claims, now) ?? "");
    const [payload, signature] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({ f: "other-file", o: "org-1", u: "user-1", e: now + 1 }),
    ).toString("base64url");

    expect(readGeneratedImageToken(`${forged}.${signature}`)).toBeNull();
    expect(readGeneratedImageToken(`${payload}.x${signature}`)).toBeNull();
    expect(readGeneratedImageToken(payload)).toBeNull();
    // Thirty days on, the link has expired.
    expect(
      readGeneratedImageToken(token, now + 31 * 24 * 60 * 60 * 1000),
    ).toBeNull();
  });
});
