import db from "@/database";
import { FileModel, KbFileModel } from "@/models";
import { removeStoredBytes } from "@/skills-sandbox/file-storage";

/**
 * Before an organization is deleted, delete its uploaded and knowledge base
 * files held in its blob providers, then their bytes. The providers go with
 * the organization, and these rows, which have no foreign key to it, would
 * otherwise refuse that. Room files go with their rooms.
 */
export async function purgeOrganizationBlobProviderFiles(
  organizationId: string,
): Promise<void> {
  const rows = await db.transaction(async (tx) => [
    ...(await FileModel.deleteHeldByBlobProviders(organizationId, tx)),
    ...(await KbFileModel.deleteHeldByBlobProviders(organizationId, tx)),
  ]);
  await removeStoredBytes(rows);
}
