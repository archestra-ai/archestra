"use client";

import { AutoRoutingSection } from "@/app/settings/llm/_parts/auto-routing-section";
import { BlockUnpricedModelsSection } from "@/app/settings/llm/_parts/block-unpriced-models-section";
import { MediaInLogsSection } from "@/app/settings/llm/_parts/media-in-logs-section";
import { ModelProvidersSection } from "@/app/settings/llm/_parts/model-providers-section";
import { UnauthenticatedLlmProxySection } from "@/app/settings/llm/_parts/unauthenticated-llm-proxy-section";
import { DisabledEnterpriseSection } from "@/components/disabled-enterprise-section";
import { SettingsSectionStack } from "@/components/settings/settings-block";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import dynamic from "@/lib/dynamic";

const LogArchiveSection = dynamic(() =>
  // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
  import("./_parts/log-archive-section.ee").then((m) => ({
    default: m.LogArchiveSection,
  })),
);

export default function LlmSettingsPage() {
  const enterpriseCoreActive = useEnterpriseFeature("core");
  return (
    <SettingsSectionStack>
      <UnauthenticatedLlmProxySection />
      <BlockUnpricedModelsSection />
      <MediaInLogsSection />
      <DisabledEnterpriseSection disabled={!enterpriseCoreActive}>
        <LogArchiveSection />
      </DisabledEnterpriseSection>
      <AutoRoutingSection />
      <ModelProvidersSection />
    </SettingsSectionStack>
  );
}
