import type { PageTabsProps } from "@/components/kit/tabs";

export const KNOWLEDGE_BASES_HREF = "/next/knowledge/knowledge-bases";
export const CONNECTORS_HREF = "/next/knowledge/connectors";
export const FILES_HREF = "/next/knowledge/files";

/** A connector's page; `fromKnowledgeBases` makes its back link return there. */
export function connectorHref(
  id: string,
  options?: { fromKnowledgeBases?: boolean },
) {
  return `${CONNECTORS_HREF}/${id}${options?.fromKnowledgeBases ? "?from=knowledge-bases" : ""}`;
}

export type KnowledgeTab = "overview" | "connectors" | "files";

/**
 * Knowledge's pages in the page bar: Overview (the knowledge bases), then
 * Connectors and Files, each its own URL. The paths stay parallel to the old
 * pages', so old links and the sidebar's highlight keep working.
 */
export function knowledgeTabs(value: KnowledgeTab): PageTabsProps {
  return {
    "aria-label": "Knowledge",
    value,
    items: [
      { value: "overview", label: "Overview", href: KNOWLEDGE_BASES_HREF },
      { value: "connectors", label: "Connectors", href: CONNECTORS_HREF },
      { value: "files", label: "Files", href: FILES_HREF },
    ],
  };
}
