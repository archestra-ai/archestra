import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import db, { schema } from "@/database";
import { isEncryptedSecret } from "@/utils/crypto";
import SecretModel from "./secret";

describe("SecretModel", () => {
  describe("create", () => {
    it("fits a name longer than its column instead of failing the insert", async () => {
      // `blob-provider-<a 256-character provider name>`, with a character
      // outside the BMP where the cut falls.
      const name = `blob-provider-${"n".repeat(241)}😀${"z".repeat(40)}`;

      const created = await SecretModel.create({
        name,
        secret: { accessKeyId: "AKIA", secretAccessKey: "s3cr3t" },
      });

      expect(Array.from(created.name)).toHaveLength(256);
      expect(created.name).toBe(`blob-provider-${"n".repeat(241)}😀`);
      expect((await SecretModel.findById(created.id))?.secret).toEqual({
        accessKeyId: "AKIA",
        secretAccessKey: "s3cr3t",
      });

      // A name that fits is stored as it is.
      const short = await SecretModel.create({ name: "short", secret: {} });
      expect(short.name).toBe("short");

      // Updates apply the same code-point truncation bound.
      const updated = await SecretModel.update(short.id, { name });
      expect(updated?.name).toBe(`blob-provider-${"n".repeat(241)}😀`);
    });
  });

  describe("findByIds", () => {
    it("decrypts multiple secrets in bulk", async () => {
      const secrets = [
        { name: "bulk-test-1", secret: { apiKey: "sk-bulk-1" } },
        { name: "bulk-test-2", secret: { token: "tok-bulk-2" } },
        { name: "bulk-test-3", secret: { password: "pw-bulk-3" } },
      ];

      const created = await Promise.all(
        secrets.map((s) => SecretModel.create(s)),
      );

      // Verify DB stores encrypted blobs
      for (const row of created) {
        const [raw] = await db
          .select()
          .from(schema.secretsTable)
          .where(eq(schema.secretsTable.id, row.id));
        expect(isEncryptedSecret(raw.secret)).toBe(true);
      }

      // findByIds should return decrypted plaintext
      const ids = created.map((r) => r.id);
      const results = await SecretModel.findByIds(ids);

      expect(results).toHaveLength(3);
      for (const result of results) {
        expect(isEncryptedSecret(result.secret)).toBe(false);
      }

      const byName = Object.fromEntries(results.map((r) => [r.name, r]));
      expect(byName["bulk-test-1"].secret).toEqual({ apiKey: "sk-bulk-1" });
      expect(byName["bulk-test-2"].secret).toEqual({ token: "tok-bulk-2" });
      expect(byName["bulk-test-3"].secret).toEqual({ password: "pw-bulk-3" });
    });

    it("returns empty array for empty ids", async () => {
      const results = await SecretModel.findByIds([]);
      expect(results).toEqual([]);
    });
  });
});
