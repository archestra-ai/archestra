import { vi } from "vitest";

spyOnLogger();

import { beforeEach, describe, expect, test } from "vitest";
import config from "@/config";
import logger from "@/logging";
import { spyOnLogger } from "@/test/logging";
// oxlint-disable-next-line no-restricted-imports -- dual-licensed code under test
import { assertRetentionConfigLicensed } from "./license-gate.ee";

describe("assertRetentionConfigLicensed", () => {
  const originalCore = config.enterpriseFeatures.core;
  const originalArchiveDays = config.logArchive.afterDays;

  beforeEach(() => {
    vi.clearAllMocks();
    config.retention.llmLogsDays = 0;
    config.retention.mcpLogsDays = 0;
    config.retention.chatConversationsDays = 0;
    config.auditLog.retentionDays = 0;
    config.enterpriseFeatures.core = originalCore;
    config.logArchive.afterDays = originalArchiveDays;
  });

  test("no-op when no retention window is configured, licensed or not", () => {
    config.enterpriseFeatures.core = false;
    expect(() => assertRetentionConfigLicensed()).not.toThrow();
  });

  test("throws when a window is configured without an enterprise license", () => {
    config.enterpriseFeatures.core = false;
    config.retention.mcpLogsDays = 30;
    expect(() => assertRetentionConfigLicensed()).toThrow(
      /requires an enterprise license/,
    );
  });

  test("throws when audit-log retention is configured without a license", () => {
    config.enterpriseFeatures.core = false;
    config.auditLog.retentionDays = 90;
    expect(() => assertRetentionConfigLicensed()).toThrow(
      /requires an enterprise license/,
    );
  });

  test("passes when configured with a license", () => {
    config.enterpriseFeatures.core = true;
    config.retention.llmLogsDays = 90;
    expect(() => assertRetentionConfigLicensed()).not.toThrow();
  });

  test("warns when the interaction window can under-count monthly cost limits", () => {
    config.enterpriseFeatures.core = true;
    config.retention.llmLogsDays = 30;
    assertRetentionConfigLicensed();
    expect(logger.warn).toHaveBeenCalledWith(
      { llmLogsDays: 30 },
      expect.stringContaining("cost-limit"),
    );
  });

  test("does not warn for windows of 32 days or more", () => {
    config.enterpriseFeatures.core = true;
    config.retention.llmLogsDays = 32;
    assertRetentionConfigLicensed();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  describe("log archive", () => {
    beforeEach(() => {
      config.enterpriseFeatures.core = true;
      config.logArchive.afterDays = 35;
    });

    test("passes alone, and next to chat retention", () => {
      config.retention.chatConversationsDays = 30;
      expect(() => assertRetentionConfigLicensed()).not.toThrow();
    });

    test("refuses LLM or MCP log retention next to it", () => {
      config.retention.llmLogsDays = 365;
      expect(() => assertRetentionConfigLicensed()).toThrow(
        /ARCHESTRA_LOG_ARCHIVE_AFTER_DAYS and ARCHESTRA_LLM_LOGS_RETENTION_DAYS can't both be set/,
      );
      config.retention.llmLogsDays = 0;
      config.retention.mcpLogsDays = 365;
      expect(() => assertRetentionConfigLicensed()).toThrow(
        /ARCHESTRA_MCP_LOGS_RETENTION_DAYS can't both be set/,
      );
    });

    test("refuses an age under 35 days", () => {
      config.logArchive.afterDays = 30;
      expect(() => assertRetentionConfigLicensed()).toThrow(/at least 35/);
    });
  });
});
