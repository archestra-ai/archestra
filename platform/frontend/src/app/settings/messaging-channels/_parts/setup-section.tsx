"use client";

import { CheckCircle2 } from "lucide-react";
import { useState } from "react";
import { Button as KitButton } from "@/components/kit/button";
import { Skeleton as KitSkeleton } from "@/components/kit/skeleton";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ChannelDocsLink, ChannelSection, StatusBadge } from "./channel-layout";
import { useChannelVariant } from "./channel-variant.context";

export function SetupSection({
  allStepsCompleted,
  isLoading,
  providerLabel,
  docsUrl,
  collapseWhenDone = false,
  children,
}: {
  allStepsCompleted: boolean;
  isLoading: boolean;
  providerLabel: string;
  docsUrl: string | null;
  /**
   * Fold the steps away once they are all done, so the page leads with what
   * the provider is used for rather than with a finished checklist.
   */
  collapseWhenDone?: boolean;
  children: React.ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const collapsed = collapseWhenDone && allStepsCompleted && !expanded;
  if (useChannelVariant() === "kit") {
    // One card, a step per row, like the kit's setup steps. Done, it folds
    // to its heading and "Show setup"; the docs are on the page bar.
    return (
      <ChannelSection
        title="Setup"
        badge={
          !isLoading &&
          allStepsCompleted && (
            <StatusBadge tone="success">Completed</StatusBadge>
          )
        }
        actions={
          collapseWhenDone &&
          allStepsCompleted &&
          !isLoading && (
            <KitButton
              type="button"
              variant="ghost"
              size="sm"
              aria-expanded={!collapsed}
              onClick={() => setExpanded((value) => !value)}
            >
              {collapsed ? "Show setup" : "Hide setup"}
            </KitButton>
          )
        }
      >
        {isLoading ? (
          <KitSkeleton className="h-56 w-full" />
        ) : (
          !collapsed && (
            <div className="flex flex-col divide-y divide-[color:var(--divider,var(--border))] overflow-hidden rounded-lg border bg-card text-sm">
              {children}
            </div>
          )
        )}
      </ChannelSection>
    );
  }
  return (
    <ChannelSection
      title="Setup"
      badge={
        !isLoading &&
        allStepsCompleted && (
          <StatusBadge tone="success">
            <CheckCircle2 />
            Completed
          </StatusBadge>
        )
      }
      description={
        !isLoading &&
        !collapsed &&
        `Connect ${providerLabel} so agents can receive and respond to messages.`
      }
      actions={
        <>
          {collapseWhenDone && allStepsCompleted && !isLoading && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-expanded={!collapsed}
              onClick={() => setExpanded((value) => !value)}
            >
              {collapsed ? "Show setup" : "Hide setup"}
            </Button>
          )}
          <ChannelDocsLink href={docsUrl} />
        </>
      }
    >
      {isLoading ? (
        <Skeleton className="h-56 w-full" />
      ) : (
        !collapsed && children
      )}
    </ChannelSection>
  );
}
