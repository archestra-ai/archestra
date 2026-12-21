"use client";

import { AGENT_CATALOG_NAMES } from "@archestra/shared";
import { Bot } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { AgentForm } from "@/components/agent-form";
import {
  type AgentCatalogTemplate,
  useAvailableAgentCatalogTemplates,
} from "@/components/agent-pages/agent-catalog";
import { defaultAgentRuntime } from "@/components/agent-runtime-fields";
import { Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { Notice } from "@/components/kit/notice";
import {
  PAGE_COLUMN_CLASS,
  PageBar,
  PageTitle,
} from "@/components/kit/page-header";
import { SaveBar } from "@/components/kit/save-bar";
import { Skeleton } from "@/components/kit/skeleton";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { AGENTS_HREF, agentHref, NEW_AGENT_HREF } from "../_parts/agent-links";
import { FormStateBridge, type FormState } from "../_parts/form-state-bridge";
import {
  CHAT_SOURCE,
  IMAGE_SOURCE,
  SOURCE_PARAM,
  SourceChooser,
} from "../_parts/source-chooser";

/**
 * /next: a new agent. First what it runs on (`?from=`), then the shared
 * agent form, the same one the old pages use, with a bar that creates it.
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
  const router = useRouter();
  const { templates, isLoading, isError, refetch } =
    useAvailableAgentCatalogTemplates();
  // The form's runtime field reads this list afresh as it appears, and the
  // list is empty meanwhile. The choice stands through that: without it the
  // page would take the form away, show it again and never stop.
  const [chosen, setChosen] = useState<AgentCatalogTemplate | null>(null);
  const listed =
    source === CHAT_SOURCE || source === IMAGE_SOURCE
      ? null
      : (templates.find((each) => each.id === source) ?? null);
  if (listed && !chosen) setChosen(listed);
  const template = chosen ?? listed;
  // One object for as long as the choice stands: the form seeds itself again
  // whenever its initial values change identity, which would discard every
  // keystroke.
  const imageValues = useMemo(
    () =>
      source === IMAGE_SOURCE ? { runtime: defaultAgentRuntime() } : undefined,
    [source],
  );

  const [formState, setFormState] = useState<FormState | null>(null);
  const [dirty, setDirty] = useState(false);
  const [tried, setTried] = useState(false);
  const [created, setCreated] = useState<{
    id: string;
    name: string;
    hasRuntime: boolean;
  } | null>(null);
  const { data: canRead, isPending: readPending } = useHasPermissions({
    agent: ["read"],
  });
  const { data: canChat, isPending: chatPending } = useHasPermissions({
    chat: ["read", "create"],
  });
  useEffect(() => {
    if (!created || readPending || !canRead || chatPending) return;
    // A runtime agent usually needs a sign-in or a credential before its
    // first run, so it opens on its own page, where that setup is listed.
    router.push(
      canChat && !created.hasRuntime
        ? `/chat?agentId=${encodeURIComponent(created.id)}`
        : agentHref(created.id),
    );
  }, [created, readPending, canRead, canChat, chatPending, router]);

  const problem =
    formState && !formState.canSubmit && !formState.isSaving
      ? "Enter a name, and fix anything marked below."
      : null;
  const create = () => {
    setTried(true);
    if (!formState || problem || formState.isSaving) return;
    const form = document.getElementById(
      formState.formId,
    ) as HTMLFormElement | null;
    form?.requestSubmit();
  };

  if (
    isLoading &&
    !template &&
    source !== CHAT_SOURCE &&
    source !== IMAGE_SOURCE
  ) {
    return (
      <>
        <PageBar back={{ label: "Choose an agent", href: NEW_AGENT_HREF }} />
        <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
          <Skeleton className="h-12 w-1/2" />
        </div>
      </>
    );
  }
  if (!template && source !== CHAT_SOURCE && source !== IMAGE_SOURCE) {
    return (
      <>
        <PageBar back={{ label: "Choose an agent", href: NEW_AGENT_HREF }} />
        <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
          {isError ? (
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
  if (created) {
    return (
      <>
        <PageBar back={{ label: "Agents", href: AGENTS_HREF }} />
        <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
          <Notice
            tone={!readPending && !canRead ? "success" : "info"}
            title="Agent created"
          >
            {!readPending && !canRead
              ? `"${created.name}" was created. You do not have permission to view it.`
              : `Opening "${created.name}"…`}
          </Notice>
        </div>
      </>
    );
  }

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
  const startsRun = !!template?.initialValues.runtime || !!imageValues;
  return (
    <>
      <PageBar back={{ label: "Choose an agent", href: NEW_AGENT_HREF }} />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8 pb-16")}>
        <UnsavedPageGuard
          changes={dirty ? ["New agent"] : []}
          onSave={create}
        />
        <PageTitle title="New agent" chips={<Chip>{sourceLabel}</Chip>} />
        <div className="pt-12">
          <Card>
            <AgentForm
              agentType="agent"
              defaultIconType="agent"
              initialValues={template?.initialValues ?? imageValues}
              initialRuntimeId={template?.id}
              runtimeSelectedFromCatalog
              onDirtyChange={setDirty}
              onCreated={(record) => {
                setDirty(false);
                setCreated(record);
              }}
              footer={(state) => (
                <FormStateBridge state={state} onChange={setFormState} />
              )}
            />
          </Card>
        </div>
        <SaveBar
          create={{
            label: canChat && !startsRun ? "Create and chat" : "Create agent",
            cancelHref: AGENTS_HREF,
          }}
          problem={tried ? problem : null}
          saving={formState?.isSaving}
          onSave={create}
        />
      </div>
    </>
  );
}
