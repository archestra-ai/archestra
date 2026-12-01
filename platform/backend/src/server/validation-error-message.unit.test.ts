import { describe, expect, test } from "vitest";
import { z } from "zod";
import { describeRequestValidationIssues } from "./validation-error-message";

type RequestValidationIssue = Parameters<
  typeof describeRequestValidationIssues
>[0][number];

/** The issues of a failed parse, shaped as fastify-type-provider-zod reports them. */
function issuesOf(schema: z.ZodType, value: unknown): RequestValidationIssue[] {
  const result = schema.safeParse(value);
  if (result.success) throw new Error("expected the value to be refused");
  return result.error.issues.map(({ code, path, message, ...params }) => ({
    keyword: code,
    instancePath: `/${path.join("/")}`,
    message,
    params,
  }));
}

const describeFailure = (schema: z.ZodType, value: unknown) =>
  describeRequestValidationIssues(issuesOf(schema, value));

describe("describeRequestValidationIssues", () => {
  test("passes through a message the schema's author wrote, without the path", () => {
    const schema = z.object({
      name: z.string().min(1, "Team name is required"),
    });

    expect(describeFailure(schema, { name: "" })).toBe("Team name is required");
  });

  test("rewrites stock messages into sentences named after the field", () => {
    const schema = z.object({
      name: z.string().min(1).max(5),
      appName: z.string().min(3),
      role: z.string(),
      cpuLimit: z.number().max(256),
      memoryLimitMiB: z.number().positive(),
      website: z.string().url(),
      email: z.string().email(),
      kind: z.enum(["secret", "token"]),
      expiresAt: z.string().datetime(),
    });

    expect(
      describeFailure(schema, {
        name: "",
        appName: "ab",
        cpuLimit: 999,
        memoryLimitMiB: 0,
        website: "not a url",
        email: "nope",
        kind: "other",
        expiresAt: "tomorrow",
      }),
    ).toBe(
      [
        "Name is required.",
        "App name must be at least 3 characters.",
        "Role is required.",
        "CPU limit must be at most 256.",
        "Memory limit (MiB) must be greater than 0.",
        "Website must be a valid URL.",
        "Email must be a valid email address.",
        "Kind must be one of: secret, token.",
        "Expires at must be a date and time such as 2030-01-31T09:00:00Z.",
      ].join(" "),
    );
    expect(
      describeFailure(schema.pick({ name: true }), { name: "toolong" }),
    ).toBe("Name must be at most 5 characters");
  });

  test("names the item of a list, and says a wrong type in plain words", () => {
    const schema = z.object({
      redirectUris: z.array(z.string().url()).min(1),
      enabled: z.boolean(),
    });

    expect(
      describeFailure(schema, {
        redirectUris: ["https://a.example", "nope"],
        enabled: "yes",
      }),
    ).toBe(
      "Redirect URIs (item 2) must be a valid URL. Enabled must be true or false.",
    );
    expect(describeFailure(schema, { redirectUris: [], enabled: true })).toBe(
      "Redirect URIs needs at least 1 item",
    );
  });

  test("reports one problem per field and does not repeat a sentence", () => {
    const cidr = z
      .string()
      .regex(/^\d/, "Must be a CIDR such as 203.0.113.0/24");
    const schema = z.object({
      name: z
        .string()
        .min(3, "Name is too short")
        .regex(/^[a-z]+$/, "Name uses lowercase letters"),
      allowedCidrs: z.array(cidr),
    });

    expect(
      describeFailure(schema, { name: "A", allowedCidrs: ["x", "y"] }),
    ).toBe(
      "Name is too short. Allowed CIDRs (item 1) must be a CIDR such as 203.0.113.0/24. Allowed CIDRs (item 2) must be a CIDR such as 203.0.113.0/24.",
    );
  });

  test("says where a nested value sits, the field first and then what it is inside", () => {
    const schema = z.object({
      labels: z.array(z.object({ key: z.string().min(1), value: z.string() })),
      networkPolicy: z.object({
        allowedCidrs: z.array(
          z.string().regex(/^\d/, "Must be a CIDR such as 203.0.113.0/24"),
        ),
      }),
      tiers: z.array(z.strictObject({ memoryLimitMiB: z.number().max(8) })),
    });

    expect(
      describeFailure(schema, {
        labels: [{ key: "team", value: "a" }, { key: "" }],
        networkPolicy: { allowedCidrs: ["10.0.0.0/8", "nope"] },
        tiers: [{ memoryLimitMiB: 9, cpu: 1 }],
      }),
    ).toBe(
      [
        "Key in labels (item 2) is required.",
        "Value in labels (item 2) is required.",
        "Allowed CIDRs (item 2) in network policy must be a CIDR such as 203.0.113.0/24.",
        "Memory limit (MiB) in tiers (item 1) must be at most 8.",
        '"cpu" is not a field of tiers (item 1).',
      ].join(" "),
    );
  });

  test("calls an empty entry of a list empty, not required", () => {
    const schema = z.object({ redirectUris: z.array(z.string().min(1)) });

    expect(describeFailure(schema, { redirectUris: ["https://a", ""] })).toBe(
      "Redirect URIs (item 2) is empty",
    );
  });

  test("describes a value that fits no member of a union by the member it comes closest to", () => {
    const schema = z.object({
      config: z.union([
        z.object({
          type: z.literal("s3"),
          bucket: z.string().min(1),
          keyPrefix: z.string().max(4),
        }),
        z.object({
          type: z.literal("gcs"),
          bucket: z.string().regex(/^[a-z]+$/, "Must be a bucket name"),
          // Another fixed-choice field must not be mistaken for the kind.
          authMethod: z.enum(["key", "default"]).optional(),
        }),
      ]),
    });

    // The member whose `type` matches says what to fix, at its place.
    expect(
      describeFailure(schema, {
        config: { type: "s3", bucket: "b", keyPrefix: "too long" },
      }),
    ).toBe("Key prefix in config must be at most 4 characters");
    expect(describeFailure(schema, { config: { type: "s3" } })).toBe(
      "Bucket in config is required. Key prefix in config is required.",
    );
    expect(
      describeFailure(schema, { config: { type: "gcs", bucket: "B!" } }),
    ).toBe("Bucket in config must be a bucket name");
    // Meant for no member: the kinds there are, from all of them.
    expect(
      describeFailure(schema, {
        config: { type: "ftp", bucket: "b", authMethod: "chain" },
      }),
    ).toBe("Type in config must be one of: gcs, s3");
    expect(describeFailure(schema, { config: { bucket: "b" } })).toBe(
      "Type in config must be one of: gcs, s3",
    );
    // A union declared with its distinguishing field says the same.
    expect(
      describeFailure(
        z.object({
          config: z.discriminatedUnion("type", [
            z.object({ type: z.literal("s3"), bucket: z.string() }),
            z.object({ type: z.literal("gcs"), bucket: z.string() }),
          ]),
        }),
        { config: { type: "ftp" } },
      ),
    ).toBe("Type in config must be one of: s3, gcs");
    // A union of plain values has no member to point at.
    expect(
      describeFailure(z.object({ size: z.union([z.string(), z.number()]) }), {
        size: true,
      }),
    ).toBe("Size is not valid");
  });

  test("recognises Zod's own wrong-type message for every kind of value a request can hold", () => {
    const schema = z.object({ count: z.number(), name: z.string() });

    for (const count of [null, "", "3", true, [], {}]) {
      expect(describeFailure(schema, { count, name: "a" })).toBe(
        "Count must be a number",
      );
    }
    expect(describeFailure(schema, { name: "a" })).toBe("Count is required");
    expect(describeFailure(schema, { count: 1, name: null })).toBe(
      "Name must be text",
    );
  });

  test("names fields the request does not have", () => {
    const schema = z.strictObject({ name: z.string() });

    expect(describeFailure(schema, { name: "a", scope: "org" })).toBe(
      '"scope" is not a field of this request',
    );
  });

  test("keeps an author's message that only looks like a stock one", () => {
    const schema = z.object({
      url: z.string().refine(() => false, "Invalid redirect URI: use HTTPS"),
    });

    expect(describeFailure(schema, { url: "http://x" })).toBe(
      "Invalid redirect URI: use HTTPS",
    );
  });
});
