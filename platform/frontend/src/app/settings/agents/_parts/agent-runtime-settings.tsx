"use client";

import { DocsPage, getDocsUrl } from "@archestra/shared";
import { Laptop, Pencil, Plus, Trash2 } from "lucide-react";
import { siKubernetes } from "simple-icons";
import { AgentRuntimeUnavailableNotice } from "@/components/agent-runtime-unavailable-notice";
import { ButtonWithTooltip } from "@/components/button-with-tooltip";
import { ExternalDocsLink } from "@/components/external-docs-link";
import Link from "@/components/link";
import { RuntimeTemplateSection } from "@/components/settings/runtime-template-section";
import { SettingsBlock } from "@/components/settings/settings-block";
import { TableRowActions } from "@/components/table-row-actions";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { cn } from "@/lib/utils/tailwind";
import { RuntimeTiersBlock } from "./runtime-tiers-block";

/** Settings → Agents → Runtimes: the runtimes agents run in, their tiers and backend. */
export function AgentRuntimeSettings() {
  const { data: canEditTiers } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const runtimeBackend = useFeature("agentRuntimeBackend");
  const runtimeEnabled = useFeature("agentRuntime");
  const onComputers = runtimeBackend?.name === "computer";
  return (
    <div className="space-y-3">
      {runtimeEnabled === false && <AgentRuntimeUnavailableNotice />}
      <div className={cn("space-y-6", runtimeEnabled !== true && "opacity-50")}>
        <RuntimeTemplateSection disabled={runtimeEnabled !== true} />
        {runtimeBackend && !onComputers && (
          <RuntimeTiersBlock
            canEdit={canEditTiers === true && runtimeEnabled === true}
          />
        )}
        {runtimeBackend &&
          (onComputers ? (
            <ComputerBackendSection />
          ) : (
            <RuntimeBackendSection />
          ))}
      </div>
    </div>
  );
}

function ComputerBackendSection() {
  return (
    <SettingsBlock
      id="runtime-backend"
      title="Runtime backend"
      description="Where delegated Agent tasks run."
    >
      <div className="flex items-center gap-3 rounded-lg border p-3">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-md border bg-background">
          <Laptop aria-hidden className="size-5" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-medium">People's computers</h3>
          <p className="text-xs text-muted-foreground">
            Each task runs on the computer of the person who starts it, with the
            Claude Code or Codex installed there.{" "}
            <Link href="/agent-bridge" className="underline underline-offset-4">
              Connect a computer
            </Link>
          </p>
        </div>
      </div>
    </SettingsBlock>
  );
}

function RuntimeBackendSection() {
  return (
    <SettingsBlock
      id="runtime-backend"
      title="Runtime backend"
      description={
        <>
          Runtime backends provide the isolated environment where delegated
          Agent tasks run.{" "}
          <ExternalDocsLink
            href={getDocsUrl(DocsPage.PlatformAgentRuntime)}
            className="whitespace-nowrap"
          >
            Learn more
          </ExternalDocsLink>
        </>
      }
      control={
        <ButtonWithTooltip
          type="button"
          size="sm"
          disabled
          disabledText="Additional runtime backends are coming soon."
        >
          <Plus className="size-4" />
          <span>Add backend</span>
        </ButtonWithTooltip>
      }
    >
      <div className="flex flex-col gap-3 rounded-lg border p-3 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-md border bg-background">
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              className="size-5"
              fill={`#${siKubernetes.hex}`}
            >
              <path d={siKubernetes.path} />
            </svg>
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-medium">Kubernetes</h3>
            <p className="text-xs text-muted-foreground">
              Runs each delegated task in an isolated Kubernetes Job
            </p>
          </div>
        </div>
        <div className="self-end sm:self-auto">
          <TableRowActions
            itemName="Kubernetes"
            actions={[
              {
                icon: <Pencil className="size-4" />,
                label: "Edit",
                disabled: true,
                disabledTooltip:
                  "Backend configuration is managed by the deployment today.",
              },
              {
                icon: <Trash2 className="size-4" />,
                label: "Delete",
                variant: "destructive",
                disabled: true,
                disabledTooltip:
                  "Kubernetes is the only supported backend and cannot be removed.",
              },
            ]}
          />
        </div>
      </div>
    </SettingsBlock>
  );
}
