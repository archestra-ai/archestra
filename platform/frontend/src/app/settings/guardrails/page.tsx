import { AppaGithubSyncPanel } from "@/app/openappa/_parts/appa-github-sync-panel";
import { SettingsSectionStack } from "@/components/settings/settings-block";
import {
  OpenAppaAnnotatorModelSetting,
  OpenAppaClientCoverageSetting,
  OpenAppaEnforcedMarksSetting,
  OpenAppaEnforcementSetting,
  OpenAppaPersonApprovalSetting,
  OpenAppaReviewSummaryModelSetting,
} from "./openappa-settings-sections";

export default function OpenAppaSettingsPage() {
  return (
    <SettingsSectionStack className="max-w-4xl">
      <OpenAppaEnforcementSetting />
      <OpenAppaPersonApprovalSetting />
      <OpenAppaEnforcedMarksSetting />
      <OpenAppaAnnotatorModelSetting />
      <OpenAppaReviewSummaryModelSetting />
      <OpenAppaClientCoverageSetting />
      <AppaGithubSyncPanel />
    </SettingsSectionStack>
  );
}
