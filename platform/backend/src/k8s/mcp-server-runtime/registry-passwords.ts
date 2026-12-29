import { secretManager } from "@/secrets-manager";
import type { CatalogItem } from "./runtime-backend";

/**
 * The registry passwords saved with a catalog item, by the key they have in
 * its secret. They live there and not on the install.
 */
export async function loadRegistryPasswords(
  catalogItem: CatalogItem | undefined,
): Promise<Record<string, string>> {
  if (
    !catalogItem?.localConfigSecretId ||
    !catalogItem.localConfig?.imagePullSecrets?.length
  ) {
    return {};
  }
  const stored = await secretManager().getSecret(
    catalogItem.localConfigSecretId,
  );
  return Object.fromEntries(
    Object.entries(stored?.secret ?? {})
      .filter(([key]) => key.startsWith("__regcred_password:"))
      .map(([key, value]) => [key, String(value)]),
  );
}
