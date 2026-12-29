"use client";

import { DocsPage, getDocsUrl } from "@archestra/shared";
import { Database } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/kit/button";
import { EmptyCard } from "@/components/kit/empty-card";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import Link from "@/components/link";
import { SmallTeamTierBanner } from "@/components/small-team-tier-banner";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useIsKnowledgeBaseConfigured } from "@/lib/knowledge/knowledge-base.query";
import { useOrganization } from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import { type KnowledgeTab, knowledgeTabs } from "./knowledge-links";

export const KNOWLEDGE_SETTINGS_HREF = "/settings/knowledge";
export const EMBEDDING_DOCS_URL = getDocsUrl(
  DocsPage.PlatformKnowledgeSettings,
  "embedding-model",
);

/**
 * One of Knowledge's three pages: the "Knowledge" title with its tabs in the
 * page bar, the tab's actions on the right, and the content column below.
 */
export function KnowledgePage({
  tab,
  actions,
  children,
}: {
  tab: KnowledgeTab;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title="Knowledge"
        tabs={knowledgeTabs(tab)}
        actions={
          <>
            <SmallTeamTierBanner compact />
            {actions}
          </>
        }
      />
      <div
        className={cn(
          PAGE_COLUMN_CLASS,
          "flex min-h-0 flex-1 flex-col gap-8 pt-8",
        )}
      >
        {children}
      </div>
    </div>
  );
}

/**
 * Whether knowledge can be used yet: it needs an embedding model. `ready`
 * stays false until the organization has loaded, so nothing is claimed early.
 */
export function useKnowledgeConfigured() {
  const organization = useOrganization();
  const configured = useIsKnowledgeBaseConfigured();
  return { ready: organization.isSuccess, configured };
}

/** The action that sets the embedding model, or who to ask for it. */
export function EmbeddingModelAction({
  variant,
}: {
  variant: "primary" | "secondary";
}) {
  const { data: canOpenSettings } = useHasPermissions({
    organizationSettings: ["read"],
  });
  if (canOpenSettings === undefined) return null;
  if (!canOpenSettings) {
    return (
      <span className="text-sm text-muted-foreground">
        Ask an admin to choose one
      </span>
    );
  }
  return (
    <Button variant={variant} asChild>
      <Link href={KNOWLEDGE_SETTINGS_HREF}>Choose embedding model</Link>
    </Button>
  );
}

/**
 * Connectors and Files before an embedding model is chosen: nothing there can
 * be indexed yet, so the page says what comes first instead of its list.
 */
export function EmbeddingRequiredCard() {
  return (
    <EmptyCard
      icon={Database}
      title="Choose an embedding model first"
      description="Knowledge needs an embedding model to index documents so your agents can search them."
      action={<EmbeddingModelAction variant="primary" />}
      secondaryAction={
        <Button asChild>
          <a
            href={EMBEDDING_DOCS_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            Learn more
          </a>
        </Button>
      }
    />
  );
}
