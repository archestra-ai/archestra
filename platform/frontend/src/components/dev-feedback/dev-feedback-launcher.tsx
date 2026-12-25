"use client";

import { useFeature } from "@/lib/config/config.query";
import dynamic from "@/lib/dynamic";

const DevFeedbackOverlay = dynamic(
  async () => (await import("./dev-feedback-overlay")).DevFeedbackOverlay,
);

/**
 * Mounts the internal UI feedback overlay only on deployments that set
 * `ARCHESTRA_DEV_FEEDBACK_ENABLED`, and only then loads its code.
 */
export function DevFeedbackLauncher() {
  const enabled = useFeature("devFeedbackEnabled");
  return enabled ? <DevFeedbackOverlay /> : null;
}
