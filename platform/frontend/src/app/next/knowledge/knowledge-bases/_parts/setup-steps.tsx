"use client";

import { Database, Plug, Sparkles } from "lucide-react";
import { Button } from "@/components/kit/button";
import type { SetupStep } from "@/components/kit/setup-steps";
import Link from "@/components/link";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useKnowledgeBasesPaginated } from "@/lib/knowledge/knowledge-base.query";
import { FILES_HREF } from "../../_parts/knowledge-links";
import {
  EmbeddingModelAction,
  KNOWLEDGE_SETTINGS_HREF,
  useKnowledgeConfigured,
} from "../../_parts/knowledge-page";

/**
 * Knowledge's golden path: an embedding model, then a knowledge base, then
 * something in it (a connector, or uploaded files). Null until every answer
 * is in, and for people who can't create knowledge bases (they get the
 * plain empty state).
 */
export function useKnowledgeSetupSteps({
  onCreateKnowledgeBase,
  onAddConnector,
}: {
  onCreateKnowledgeBase: () => void;
  /** Opens "Add connector" for this knowledge base. */
  onAddConnector: (knowledgeBaseId: string) => void;
}): SetupStep[] | null {
  const { ready, configured } = useKnowledgeConfigured();
  const { data: canCreate } = useHasPermissions({
    knowledgeSource: ["create"],
  });
  // The first page of every knowledge base, unfiltered: whether there is one,
  // and whether any has content yet.
  const probe = useKnowledgeBasesPaginated({ limit: 50, offset: 0 });
  if (!ready || canCreate !== true || !probe.isSuccess) return null;
  const knowledgeBases = probe.data?.data ?? [];
  const hasKnowledgeBase = (probe.data?.pagination.total ?? 0) > 0;
  const hasContent = knowledgeBases.some(
    (kb) => kb.connectors.length > 0 || kb.totalDocsIndexed > 0,
  );
  const target = knowledgeBases[0];
  return [
    {
      id: "embedding",
      icon: <Sparkles />,
      title: "Choose an embedding model",
      description:
        "Knowledge uses it to index documents so your agents can search them.",
      done: configured,
      action: (variant) => <EmbeddingModelAction variant={variant} />,
      manageHref: KNOWLEDGE_SETTINGS_HREF,
    },
    {
      id: "knowledge-base",
      icon: <Database />,
      title: "Create a knowledge base",
      description:
        "A knowledge base groups the content an agent can answer from.",
      done: hasKnowledgeBase,
      // Nothing can be indexed before the model is chosen, so the step's
      // button waits for the one above it.
      action: (variant) =>
        configured ? (
          <Button
            type="button"
            variant={variant}
            onClick={onCreateKnowledgeBase}
          >
            Create knowledge base
          </Button>
        ) : null,
    },
    {
      id: "content",
      icon: <Plug />,
      title: "Add content",
      description:
        "Connect a source such as Confluence or GitHub, or upload files.",
      done: hasContent,
      action: (variant) =>
        target ? (
          <>
            <Button asChild>
              <Link href={FILES_HREF}>Upload files</Link>
            </Button>
            <Button
              type="button"
              variant={variant}
              onClick={() => onAddConnector(target.id)}
            >
              Add connector
            </Button>
          </>
        ) : null,
    },
  ];
}
