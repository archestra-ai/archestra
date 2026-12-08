import { SecretsManagerType } from "@archestra/shared";
import { type Transaction, withDbTransaction } from "@/database";
import logger from "@/logging";
import SecretModel from "@/models/secret";
import {
  ApiError,
  type ISecretManager,
  SECRETS_MANAGER_UNAVAILABLE_INTERNAL_CODE,
  type SecretReadOptions,
  type SecretsConnectivityResult,
  type SecretValue,
  type SecretWriteOptions,
  type SelectSecret,
  type VaultConfig,
} from "@/types";
import { extractVaultErrorMessage } from "./utils";
import { VaultClient } from "./vault-client.ee";

/**
 * Vault-backed implementation of SecretManager
 * Stores secret metadata in PostgreSQL with isVault=true, actual secrets in HashiCorp Vault
 *
 * Extends VaultClient which handles all Vault HTTP/auth logic (token, K8s, AWS IAM)
 * and secret retrieval (KV v1/v2). This class adds the DB-dependent ISecretManager methods.
 */
export default class VaultSecretManager
  extends VaultClient
  implements ISecretManager
{
  readonly type = SecretsManagerType.Vault;

  constructor(config: VaultConfig) {
    super(config);

    if (config.authMethod === "kubernetes") {
      if (!config.k8sRole) {
        throw new Error(
          "VaultSecretManager: k8sRole is required for Kubernetes authentication",
        );
      }
    } else if (config.authMethod === "aws") {
      if (!config.awsRole) {
        throw new Error(
          "VaultSecretManager: awsRole is required for AWS IAM authentication",
        );
      }
    } else if (config.authMethod !== "token") {
      throw new Error("VaultSecretManager: invalid authentication method");
    }
  }

  /**
   * Handle Vault operation errors by logging and throwing user-friendly ApiError
   */
  protected override handleVaultError(
    error: unknown,
    operationName: string,
    context: Record<string, unknown> = {},
  ): never {
    const vaultError = extractVaultErrorMessage(error);
    // The Vault detail goes into the message text (not only the structured
    // fields) because retained log records keep just the message line —
    // without it, a forwarded log trail only shows a generic failure.
    logger.error(
      { error, vaultError, ...context },
      `VaultSecretManager.${operationName}: failed (${vaultError})`,
    );

    if (error instanceof ApiError) {
      throw error;
    }

    // The user-facing message stays generic (Vault internals aren't for end
    // users), but the original error rides along as `cause` so error tracking
    // can report what the secrets backend actually returned.
    const apiError = new ApiError(
      503,
      "An error occurred while accessing secrets. Please try again later or contact your administrator.",
      SECRETS_MANAGER_UNAVAILABLE_INTERNAL_CODE,
    );
    apiError.cause = error;
    throw apiError;
  }

  async createSecret(
    secretValue: SecretValue,
    name: string,
    forceDB?: boolean,
  ): Promise<SelectSecret> {
    // If forceDB is true, store directly in database (e.g., for OAuth tokens)
    if (forceDB) {
      logger.info(
        { name },
        "VaultSecretManager.createSecret: forceDB=true, storing in database",
      );
      return await SecretModel.create({
        name,
        secret: secretValue,
      });
    }

    const sanitizedName = sanitizeVaultSecretName(name);

    const dbRecord = await SecretModel.create({
      name: sanitizedName,
      secret: {},
      isVault: true,
    });

    const vaultPath = this.getVaultPath(dbRecord.name, dbRecord.id);
    try {
      await this.writeToPath(
        vaultPath,
        this.buildWritePayload({ value: JSON.stringify(secretValue) }),
      );
      logger.info(
        { vaultPath, kvVersion: this.config.kvVersion },
        "VaultSecretManager.createSecret: secret created",
      );
    } catch (error) {
      await SecretModel.delete(dbRecord.id);
      this.handleVaultError(error, "createSecret", { vaultPath });
    }

    return {
      ...dbRecord,
      secret: secretValue,
    };
  }

  async deleteSecret(secid: string): Promise<boolean> {
    const dbRecord = await SecretModel.findById(secid);
    if (!dbRecord) {
      return false;
    }

    if (dbRecord.isVault) {
      const deletePath = this.getVaultMetadataPath(dbRecord.name, secid);
      try {
        await this.deleteAtPath(deletePath);
        logger.info(
          { deletePath, kvVersion: this.config.kvVersion },
          `VaultSecretManager.deleteSecret: secret ${this.config.kvVersion === "1" ? "deleted" : "permanently deleted"}`,
        );
      } catch (error) {
        this.handleVaultError(error, "deleteSecret", { deletePath });
      }
    }

    return await SecretModel.delete(secid);
  }

  async removeSecret(secid: string): Promise<boolean> {
    return await this.deleteSecret(secid);
  }

  /**
   * The metadata row is read through the caller's transaction when one is
   * given (and locked with `forUpdate`), so a caller serialising on that row
   * holds it across the Vault read and does not need a second pooled
   * connection. There is no process-local cache here, so `skipCache` is moot.
   */
  async getSecret(
    secid: string,
    options?: SecretReadOptions,
  ): Promise<SelectSecret | null> {
    const dbRecord = options?.transaction
      ? options.forUpdate
        ? await SecretModel.findByIdForUpdate(secid, options.transaction)
        : await SecretModel.findById(secid, options.transaction)
      : await SecretModel.findById(secid);
    if (!dbRecord) {
      return null;
    }
    return this.withVaultValue(dbRecord);
  }

  /** One query for the metadata rows; each Vault value is still its own read. */
  async getSecrets(secids: string[]): Promise<Map<string, SelectSecret>> {
    const rows = await SecretModel.findByIds([...new Set(secids)]);
    const secrets = await Promise.all(
      rows.map((row) => this.withVaultValue(row)),
    );
    return new Map(secrets.map((secret) => [secret.id, secret]));
  }

  private async withVaultValue(dbRecord: SelectSecret): Promise<SelectSecret> {
    if (!dbRecord.isVault) {
      return dbRecord;
    }

    const vaultPath = this.getVaultPath(dbRecord.name, dbRecord.id);
    try {
      const vaultResponse = await this.readFromPath(vaultPath);
      const secretData = this.extractSecretData(vaultResponse);
      const secretValue = JSON.parse(secretData.value) as SecretValue;
      logger.info(
        { vaultPath, kvVersion: this.config.kvVersion },
        "VaultSecretManager.getSecret: secret retrieved",
      );

      return {
        ...dbRecord,
        secret: secretValue,
      };
    } catch (error) {
      this.handleVaultError(error, "getSecret", { vaultPath });
    }
  }

  /**
   * The metadata row is locked for the whole write, in the caller's
   * transaction or in one of its own, so two writers of the same secret (a
   * token refresh holding the row, a reconnect replacing the credential) take
   * turns at the Vault value instead of racing: the later one wins in Vault as
   * it does in the database. Repeating the Vault write on a retried
   * transaction stores the same value again.
   */
  async updateSecret(
    secid: string,
    secretValue: SecretValue,
    options?: SecretWriteOptions,
  ): Promise<SelectSecret | null> {
    const write = async (
      transaction: Transaction,
    ): Promise<SelectSecret | null> => {
      const dbRecord = await SecretModel.findByIdForUpdate(secid, transaction);
      if (!dbRecord) {
        return null;
      }

      if (!dbRecord.isVault) {
        return await SecretModel.update(
          secid,
          { secret: secretValue },
          transaction,
        );
      }

      const vaultPath = this.getVaultPath(dbRecord.name, secid);
      try {
        await this.writeToPath(
          vaultPath,
          this.buildWritePayload({ value: JSON.stringify(secretValue) }),
        );
        logger.info(
          { vaultPath, kvVersion: this.config.kvVersion },
          "VaultSecretManager.updateSecret: secret updated",
        );
      } catch (error) {
        this.handleVaultError(error, "updateSecret", { vaultPath });
      }

      const updatedRecord = await SecretModel.update(
        secid,
        { secret: {} },
        transaction,
      );
      if (!updatedRecord) {
        return null;
      }

      return {
        ...updatedRecord,
        secret: secretValue,
      };
    };
    return options?.transaction
      ? await write(options.transaction)
      : await withDbTransaction(write);
  }

  async checkConnectivity(): Promise<SecretsConnectivityResult> {
    const listBasePath = this.getListBasePath();

    try {
      const keys = await this.listKeysAtPath(listBasePath);
      return { secretCount: keys.length };
    } catch (error) {
      logger.error(
        { error, listBasePath, kvVersion: this.config.kvVersion },
        "VaultSecretManager.checkConnectivity: failed to list secrets",
      );
      const apiError = new ApiError(
        503,
        extractVaultErrorMessage(error),
        SECRETS_MANAGER_UNAVAILABLE_INTERNAL_CODE,
      );
      apiError.cause = error;
      throw apiError;
    }
  }

  override getUserVisibleDebugInfo() {
    const meta: Record<string, string> = {
      "KV Version": this.config.kvVersion,
      "Secret Path": this.config.secretPath,
      "Kubernetes Token Path": this.config.k8sTokenPath,
      "Kubernetes Mount Point": this.config.k8sMountPoint,
    };

    if (this.config.kvVersion === "2") {
      meta["Metadata Path"] = this.getListBasePath();
    }

    return {
      type: this.type,
      meta,
    };
  }

  // ============================================================
  // Private methods
  // ============================================================

  private getVaultPath(name: string, id: string): string {
    const basePath = this.config.secretPath;
    return `${basePath}/${name}-${id}`;
  }

  private getVaultMetadataPath(name: string, id: string): string {
    // KV v1 doesn't have separate metadata path - use the same path as read/write
    if (this.config.kvVersion === "1") {
      return this.getVaultPath(name, id);
    }

    // KV v2: Use configured metadata path, or fallback to replacing /data/ with /metadata/
    const metadataPath =
      this.config.secretMetadataPath ??
      this.config.secretPath.replace("/data/", "/metadata/");
    return `${metadataPath}/${name}-${id}`;
  }

  /**
   * Get the base path for listing secrets based on KV version
   * v2: Uses metadata path
   * v1: Uses the same secret path
   */
  private getListBasePath(): string {
    if (this.config.kvVersion === "1") {
      return this.config.secretPath;
    }
    return (
      this.config.secretMetadataPath ??
      this.config.secretPath.replace("/data/", "/metadata/")
    );
  }
}

/**
 * Sanitize a name to conform to Vault secret naming rules:
 * - Must be between 1 and 64 characters
 * - Must start with ASCII letter or '_'
 * - Must only contain ASCII letters, digits, or '_'
 */
function sanitizeVaultSecretName(name: string): string {
  if (!name || name.trim().length === 0) {
    return "secret";
  }

  // Replace any non-alphanumeric character (except underscore) with underscore
  let sanitized = name.replace(/[^a-zA-Z0-9_]/g, "_");

  // Ensure it starts with a letter or underscore
  if (!/^[a-zA-Z_]/.test(sanitized)) {
    sanitized = `_${sanitized}`;
  }

  // Trim to 64 characters
  sanitized = sanitized.slice(0, 64);

  return sanitized;
}
