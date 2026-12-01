import { describe, expect, it } from "vitest";
import { getBlobProviderLocationProblem } from "./blob-providers";

describe("getBlobProviderLocationProblem", () => {
  it("accepts the bucket and region names S3 and S3-compatible stores use", () => {
    for (const bucket of ["my-bucket", "logs.example.com", "MinIO_Bucket1"]) {
      expect(getBlobProviderLocationProblem("s3Bucket", bucket)).toBeNull();
    }
    for (const region of ["us-east-1", "auto", "eu-central-003", "nyc3"]) {
      expect(getBlobProviderLocationProblem("s3Region", region)).toBeNull();
    }
  });

  it("refuses bucket and region values no store accepts", () => {
    for (const bucket of ["Bad Bucket Name!! ../etc", "ab", "a..b", "-start"]) {
      expect(getBlobProviderLocationProblem("s3Bucket", bucket)).toMatch(
        /^Must be a bucket name/,
      );
    }
    for (const region of ["not a region!!", "us/east", ""]) {
      expect(getBlobProviderLocationProblem("s3Region", region)).toMatch(
        /^Must be a region name/,
      );
    }
  });

  it("takes a key prefix as folders, with or without outer slashes, in the characters the stores accept", () => {
    for (const prefix of [
      "",
      "exports",
      "exports/costs/",
      "/team=a/2026.11",
      "a//b",
      // Object keys are free text in S3, Cloud Storage and Azure.
      "team exports/2026",
      "année/données",
      "экспорт/2026",
      "导出/成本",
      "a+b@c:d",
      "it's (ok), really!",
      "reports.d/.hidden/v1.2",
      "a/...b/c..",
      "a/<b>",
    ]) {
      expect(getBlobProviderLocationProblem("keyPrefix", prefix)).toBeNull();
    }
  });

  it("refuses a key prefix that climbs out, or holds a backslash or a control character", () => {
    for (const prefix of [
      "../../etc/ <x>",
      "exports/../secrets",
      "./exports",
      "a/./b",
      "a/..",
      "exports\\costs",
      "tab\there",
      "new\nline",
      "nul\u0000",
      "line\u2028separator",
    ]) {
      expect(getBlobProviderLocationProblem("keyPrefix", prefix)).toMatch(
        /^Must be a folder path/,
      );
    }
  });
});
