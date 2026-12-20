"use client";

import type { AgentCatalogId } from "@archestra/shared";
import { Code, Network } from "lucide-react";
import type { ReactNode } from "react";
import { AgentIcon } from "@/components/agent-icon";
import {
  CatalogAgentIcon,
  PlatformAgentIcon,
  useAvailableAgentCatalogTemplates,
} from "@/components/agent-pages/agent-catalog";
import { ChoiceCard, ChoiceGrid } from "@/components/kit/choice-card";
import { LoadError } from "@/components/kit/load-error";
import { Notice } from "@/components/kit/notice";
import { Skeleton } from "@/components/kit/skeleton";
import { Tooltip } from "@/components/kit/tooltip";
import { a2aRemoteAgentNewHref } from "@/lib/a2a-remote-agent-route";
import { useAppIconLogo, useAppName } from "@/lib/hooks/use-app-name";
import { NEW_AGENT_HREF } from "./agent-links";

/** The New page's first step: what the agent runs on. */
export const SOURCE_PARAM = "from";
export const CHAT_SOURCE = "chat";
export const IMAGE_SOURCE = "image";

export function sourceHref(source: string): string {
  return `${NEW_AGENT_HREF}?${SOURCE_PARAM}=${encodeURIComponent(source)}`;
}

/**
 * The agent to start from: the platform's own, an Agent Runtime template,
 * the reader's own image, or an external agent over A2A. Each choice is a
 * link, so Back returns to this list.
 */
export function SourceChooser({
  canCreate,
  runtimeAvailable,
}: {
  canCreate: boolean;
  /** Agent Runtime is on; undefined while loading. */
  runtimeAvailable: boolean | undefined;
}) {
  const appName = useAppName();
  const appIconLogo = useAppIconLogo();
  const {
    templates,
    canUseCustomImage,
    hasRuntimeAccess,
    isError,
    isLoading,
    refetch,
  } = useAvailableAgentCatalogTemplates();
  const showsRuntimes = hasRuntimeAccess === true;
  const createReason = canCreate
    ? undefined
    : "Requires permission to create agents.";
  const runtimeReason =
    createReason ?? (runtimeAvailable ? undefined : "Requires Agent Runtime.");

  return (
    <div className="flex flex-col gap-12">
      <section aria-label="Choose an agent" className="flex flex-col gap-3">
        <h2 className="text-base font-medium text-strong">Choose an agent</h2>
        {showsRuntimes && runtimeAvailable === false && (
          <Notice tone="warning" title="Agent Runtime is off">
            Agents that run in their own container can't be created until it is
            turned on.
          </Notice>
        )}
        <ChoiceGrid>
          <SourceCard
            icon={<PlatformAgentIcon appIconLogo={appIconLogo} size={20} />}
            title={appName}
            description={`Built into ${appName} for chat. Choose its model, instructions, and tools.`}
            href={sourceHref(CHAT_SOURCE)}
            reason={createReason}
          />
          {showsRuntimes &&
            (runtimeAvailable === undefined || isLoading ? (
              [0, 1, 2].map((index) => (
                <Skeleton key={index} className="h-[104px] rounded-lg" />
              ))
            ) : isError ? (
              <div className="col-span-full">
                <LoadError
                  variant="inline"
                  title="Couldn't load Agent Runtimes"
                  onRetry={() => void refetch()}
                />
              </div>
            ) : (
              <>
                {templates.map((template) => (
                  <SourceCard
                    key={template.id}
                    icon={
                      template.customTemplateId ? (
                        <AgentIcon icon={template.icon} size={20} />
                      ) : (
                        <CatalogAgentIcon id={template.id as AgentCatalogId} />
                      )
                    }
                    title={template.name}
                    description={template.summary}
                    href={sourceHref(template.id)}
                    reason={runtimeReason}
                  />
                ))}
                {canUseCustomImage && (
                  <SourceCard
                    icon={<Code />}
                    title="Custom image"
                    description="Run your own container image and command."
                    href={sourceHref(IMAGE_SOURCE)}
                    reason={runtimeReason}
                  />
                )}
              </>
            ))}
        </ChoiceGrid>
      </section>
      <section
        aria-label="Connect an external agent"
        className="flex flex-col gap-3"
      >
        <h2 className="text-base font-medium text-strong">
          Connect an external agent
        </h2>
        <ChoiceGrid>
          <SourceCard
            icon={<Network />}
            title="Connect via A2A"
            description="Connect an agent hosted elsewhere using its URL."
            href={a2aRemoteAgentNewHref()}
            reason={createReason}
          />
        </ChoiceGrid>
      </section>
    </div>
  );
}

/** A choice, or the same card greyed with why it can't be picked. */
function SourceCard({
  reason,
  ...card
}: {
  icon: ReactNode;
  title: string;
  description: string;
  href: string;
  reason: string | undefined;
}) {
  if (!reason) return <ChoiceCard {...card} />;
  return (
    <Tooltip content={reason}>
      {/* A disabled button hears no pointer, so the tooltip sits on this. */}
      <span className="flex">
        <ChoiceCard
          icon={card.icon}
          title={card.title}
          description={card.description}
          disabled
          className="w-full"
        />
      </span>
    </Tooltip>
  );
}
