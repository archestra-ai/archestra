"use client";

import type * as React from "react";
import { SetupSection } from "./setup-section";

/**
 * The frame of every Messaging Channels page (MS Teams, Slack, Telegram, Jira,
 * Email), so the providers read as one settings area rather than five designs.
 *
 * A page always opens with the same Setup section: the "Setup" title, one
 * standard description, the docs link, then the provider's {@link SetupStep}s.
 * What the provider is used for once it works (bots, channels, bindings)
 * follows as {@link ChannelSection}s, and rare settings as a
 * {@link ChannelAdvanced}.
 *
 * A new provider page renders this and nothing beside it; channel-pages.test.ts
 * fails otherwise.
 */
export function ChannelPage({
  providerLabel,
  docsUrl,
  setupDone,
  isLoading = false,
  collapseSetupWhenDone = false,
  steps,
  children,
}: {
  /** What this organization calls the channel, e.g. "Slack". */
  providerLabel: string;
  docsUrl: string | null;
  /** Every setup step is done. */
  setupDone: boolean;
  /**
   * The page's data is not known yet. A placeholder stands in for the steps
   * and the sections after them stay out, so the page is drawn once rather
   * than as an empty frame that the real content then replaces.
   */
  isLoading?: boolean;
  /**
   * Fold the steps away once they are all done, so the page leads with what
   * the provider is used for rather than with a finished checklist.
   */
  collapseSetupWhenDone?: boolean;
  /** The provider's {@link SetupStep}s, in the order a person does them. */
  steps: React.ReactNode;
  /** The sections after Setup, and the page's dialogs. */
  children?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-8">
      <SetupSection
        allStepsCompleted={setupDone}
        isLoading={isLoading}
        providerLabel={providerLabel}
        docsUrl={docsUrl}
        collapseWhenDone={collapseSetupWhenDone}
      >
        {steps}
      </SetupSection>
      {!isLoading && children}
    </div>
  );
}
