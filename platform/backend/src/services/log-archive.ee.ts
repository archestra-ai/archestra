// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import config from "@/config";
import { enterpriseTier } from "@/enterprise-tier";
import BlobProviderModel from "@/models/blob-provider";
import LogArchiveModel from "@/models/log-archive.ee";
import { ApiError } from "@/types";
import type { LogArchiveStatus } from "@/types/log-archive.ee";

const LOG_ARCHIVE_ENTERPRISE_MESSAGE =
  "The log archive is an enterprise feature. Please contact sales@archestra.ai to enable it.";

/**
 * An organization's log archive settings: the blob provider old log content
 * moves to. How old is deployment-wide (`ARCHESTRA_LOG_ARCHIVE_AFTER_DAYS`);
 * the archive runs only with both.
 */
class LogArchiveService {
  async getStatus(organizationId: string): Promise<LogArchiveStatus> {
    const [row, archived] = await Promise.all([
      LogArchiveModel.findByOrganization(organizationId),
      LogArchiveModel.archivedByProvider(organizationId),
    ]);
    let interactions = 0;
    let mcpToolCalls = 0;
    for (const counts of archived.values()) {
      interactions += counts.interactions;
      mcpToolCalls += counts.mcpToolCalls;
    }
    return {
      blobProviderId: row?.blobProviderId ?? null,
      afterDays: config.logArchive.afterDays,
      lastRunAt: row?.lastRunAt ?? null,
      lastRunStatus: row?.lastRunStatus ?? null,
      lastRunError: row?.lastRunError ?? null,
      archived: { interactions, mcpToolCalls },
    };
  }

  async update(params: {
    organizationId: string;
    blobProviderId: string | null;
  }): Promise<LogArchiveStatus> {
    if (!enterpriseTier.isCoreActive()) {
      throw new ApiError(403, LOG_ARCHIVE_ENTERPRISE_MESSAGE);
    }
    if (
      params.blobProviderId &&
      !(await BlobProviderModel.findById({
        id: params.blobProviderId,
        organizationId: params.organizationId,
      }))
    ) {
      throw new ApiError(400, "Blob provider not found");
    }
    await LogArchiveModel.saveSettings(params);
    return this.getStatus(params.organizationId);
  }
}

export const logArchiveService = new LogArchiveService();
