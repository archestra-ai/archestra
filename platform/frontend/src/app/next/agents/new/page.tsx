"use client";

import { AGENT_CATALOG_NAMES } from "@archestra/shared";
import { Bot } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useAvailableAgentCatalogTemplates } from "@/components/agent-pages/agent-catalog";
import { defaultAgentRuntime } from "@/components/agent-runtime-fields";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { Skeleton } from "@/components/kit/skeleton";
import { useResolveRuntimeTemplate } from "@/lib/agent-runtime-templates.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useSearchParams } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import type { AgentRuntime, DraftSeed } from "../_parts/agent-draft";
import { AGENTS_HREF, NEW_AGENT_HREF } from "../_parts/agent-links";
import { AgentPage } from "../_parts/agent-page";
import {
  CHAT_SOURCE,
  IMAGE_SOURCE,
  SOURCE_PARAM,
  SourceChooser,
} from "../_parts/source-chooser";

/**
 * /next: a new agent. First what it runs on (`?from=`), then the agent's
 * own page with every field at its default and a bar that creates it.
 */
export default function NextNewAgentPage() {
  const searchParams = useSearchParams();
  const source = searchParams.get(SOURCE_PARAM);
  const { data: canCreate } = useHasPermissions({ agent: ["create"] });
  const runtimeFeature = useFeature("agentRuntime");
  const runtimeAvailable =
    runtimeFeature === undefined ? undefined : runtimeFeature === true;

  if (!source) {
    return (
      <>
        <PageBar back={{ label: "Agents", href: AGENTS_HREF }} />
        <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
          <h1 className="pb-8 text-2xl font-medium text-strong">New agent</h1>
          <SourceChooser
            canCreate={!!canCreate}
            runtimeAvailable={runtimeAvailable}
          />
        </div>
      </>
    );
  }
  return <NewAgentFromSource key={source} source={source} />;
}

function NewAgentFromSource({ source }: { source: string }) {
  const appName = useAppName();
  const { templates, isLoading, isError, refetch } =
    useAvailableAgentCatalogTemplates();
  const resolver = useResolveRuntimeTemplate();
  const [resolved, setResolved] = useState<AgentRuntime | null>(null);
  const template =
    source === CHAT_SOURCE || source === IMAGE_SOURCE
      ? null
      : (templates.find((each) => each.id === source) ?? null);
  // A custom template's runtime is read when it is picked, as before.
  const customId = template?.customTemplateId;
  const { mutate } = resolver;
  useEffect(() => {
    if (!customId) return;
    mutate(customId, {
      onSuccess: (data) => setResolved(data.runtime as AgentRuntime),
    });
  }, [customId, mutate]);

  const image = useMemo(
    () =>
      source === IMAGE_SOURCE ? (defaultAgentRuntime() as AgentRuntime) : null,
    [source],
  );
  const seed = useMemo<DraftSeed>(
    () =>
      template
        ? {
            name: template.initialValues.name,
            description: template.initialValues.description ?? undefined,
            icon: (template.initialValues.icon as string | null) ?? null,
            systemPrompt: template.initialValues.systemPrompt ?? undefined,
            accessAllTools: template.initialValues.accessAllTools,
          }
        : {},
    [template],
  );

  const waiting =
    source !== CHAT_SOURCE &&
    source !== IMAGE_SOURCE &&
    (isLoading || (!!customId && !resolved && !resolver.isError));
  if (
    waiting ||
    (!template && source !== CHAT_SOURCE && source !== IMAGE_SOURCE)
  ) {
    return (
      <>
        <PageBar back={{ label: "Choose an agent", href: NEW_AGENT_HREF }} />
        <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
          {waiting ? (
            <Skeleton className="h-12 w-1/2" />
          ) : isError ? (
            <LoadError
              title="Couldn't load Agent Runtimes"
              onRetry={() => void refetch()}
            />
          ) : (
            <EmptyCard
              icon={Bot}
              title="This agent isn't available to you"
              description="Choose another agent to start from."
            />
          )}
        </div>
      </>
    );
  }
  if (resolver.isError) {
    return (
      <>
        <PageBar back={{ label: "Choose an agent", href: NEW_AGENT_HREF }} />
        <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
          <LoadError
            title="Couldn't load this runtime template"
            error={resolver.error}
            onRetry={() =>
              customId &&
              resolver.mutate(customId, {
                onSuccess: (data) => setResolved(data.runtime as AgentRuntime),
              })
            }
          />
        </div>
      </>
    );
  }

  const runtime =
    source === CHAT_SOURCE
      ? null
      : source === IMAGE_SOURCE
        ? image
        : customId
          ? resolved
          : ((template?.initialValues.runtime as AgentRuntime | undefined) ??
            null);
  const sourceLabel =
    source === CHAT_SOURCE
      ? appName
      : source === IMAGE_SOURCE
        ? "Custom image"
        : template?.customTemplateId
          ? template.name
          : (AGENT_CATALOG_NAMES[
              template?.id as keyof typeof AGENT_CATALOG_NAMES
            ] ??
            template?.name ??
            "");
  return (
    <AgentPage
      agent={null}
      create={{ seed, runtime, sourceLabel, backHref: NEW_AGENT_HREF }}
    />
  );
}
