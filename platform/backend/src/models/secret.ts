import { count, eq, inArray } from "drizzle-orm";
import db, { schema, type Transaction } from "@/database";
import type { InsertSecret, SelectSecret, UpdateSecret } from "@/types";
import {
  decryptSecretValue,
  encryptSecretValue,
  isEncryptedSecret,
} from "@/utils/crypto";

function decryptSecretRow<T extends SelectSecret | null | undefined>(
  row: T,
): T {
  if (!row) return row;
  if (isEncryptedSecret(row.secret)) {
    return { ...row, secret: decryptSecretValue(row.secret) };
  }
  return row;
}

/** The length of `secret.name` (varchar), in characters. */
const SECRET_NAME_MAX_LENGTH = 256;

/**
 * A secret's name is a label for people: the row's id identifies it. Callers
 * build it from a prefix and a name somebody typed (`blob-provider-<name>`),
 * which can be longer than the column, so it is cut to fit here, once, for
 * all of them. Cut by code point: half a surrogate pair is not valid text.
 */
function fitSecretName(name: string): string {
  return name.length <= SECRET_NAME_MAX_LENGTH
    ? name
    : Array.from(name).slice(0, SECRET_NAME_MAX_LENGTH).join("");
}

class SecretModel {
  /**
   * Create a new secret entry
   */
  static async create(
    input: InsertSecret,
    tx?: Transaction,
  ): Promise<SelectSecret> {
    const [secret] = await (tx ?? db)
      .insert(schema.secretsTable)
      .values({
        ...input,
        ...(input.name === undefined
          ? {}
          : { name: fitSecretName(input.name) }),
        secret: encryptSecretValue(input.secret),
      })
      .returning();

    return decryptSecretRow(secret);
  }

  /**
   * Find a secret by ID
   */
  static async findById(
    id: string,
    tx?: Transaction,
  ): Promise<SelectSecret | null> {
    const [secret] = await (tx ?? db)
      .select()
      .from(schema.secretsTable)
      .where(eq(schema.secretsTable.id, id));

    return decryptSecretRow(secret ?? null);
  }

  /**
   * Find a secret by ID inside `tx` and lock its row (SELECT ... FOR UPDATE)
   * until the transaction ends, so a concurrent writer waits for it.
   */
  static async findByIdForUpdate(
    id: string,
    tx: Transaction,
  ): Promise<SelectSecret | null> {
    const [secret] = await tx
      .select()
      .from(schema.secretsTable)
      .where(eq(schema.secretsTable.id, id))
      .for("update");

    return decryptSecretRow(secret ?? null);
  }

  /**
   * Find a secret by name
   */
  static async findByName(
    name: string,
    tx?: Transaction,
  ): Promise<SelectSecret | null> {
    const [secret] = await (tx ?? db)
      .select()
      .from(schema.secretsTable)
      .where(eq(schema.secretsTable.name, name));

    return decryptSecretRow(secret ?? null);
  }

  /**
   * When the named secret last changed, without reading or decrypting its
   * value. Null when there is no such secret.
   */
  static async findUpdatedAtByName(
    name: string,
    tx?: Transaction,
  ): Promise<Date | null> {
    const [row] = await (tx ?? db)
      .select({ updatedAt: schema.secretsTable.updatedAt })
      .from(schema.secretsTable)
      .where(eq(schema.secretsTable.name, name));
    return row?.updatedAt ?? null;
  }

  /**
   * Find multiple secrets by IDs in a single query
   */
  static async findByIds(ids: string[]): Promise<SelectSecret[]> {
    if (ids.length === 0) return [];
    const rows = await db
      .select()
      .from(schema.secretsTable)
      .where(inArray(schema.secretsTable.id, ids));
    return rows.map((row) => decryptSecretRow(row));
  }

  /**
   * Update a secret by ID
   */
  static async update(
    id: string,
    input: UpdateSecret,
    tx?: Transaction,
  ): Promise<SelectSecret | null> {
    const values = input.secret
      ? { ...input, secret: encryptSecretValue(input.secret) }
      : input;

    const [updatedSecret] = await (tx ?? db)
      .update(schema.secretsTable)
      .set(values)
      .where(eq(schema.secretsTable.id, id))
      .returning();

    return decryptSecretRow(updatedSecret);
  }

  /**
   * All secret rows exactly as stored, without decryption. Used by the
   * startup encryption-key canary check, which probes decryptability itself.
   */
  static async findAllRaw(): Promise<SelectSecret[]> {
    return db.select().from(schema.secretsTable);
  }

  static async count(): Promise<number> {
    const [{ secretCount }] = await db
      .select({ secretCount: count() })
      .from(schema.secretsTable);
    return secretCount;
  }

  /**
   * Overwrite a row's stored secret blob directly, WITHOUT re-encrypting.
   * Used only by the encryption-key re-encryption migration, which supplies a
   * value already encrypted under the new key. Never use for normal writes —
   * those go through {@link create}/{@link update}, which encrypt.
   */
  static async updateRawSecret(
    id: string,
    encrypted: { __encrypted: string },
  ): Promise<void> {
    await db
      .update(schema.secretsTable)
      .set({ secret: encrypted })
      .where(eq(schema.secretsTable.id, id));
  }

  /**
   * Delete a secret by ID
   */
  static async delete(id: string): Promise<boolean> {
    const result = await db
      .delete(schema.secretsTable)
      .where(eq(schema.secretsTable.id, id));

    return result.rowCount !== null && result.rowCount > 0;
  }
}

export default SecretModel;
