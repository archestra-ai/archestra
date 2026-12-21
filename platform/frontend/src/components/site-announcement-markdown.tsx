"use client";

import type { ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { ANNOUNCEMENT_LINK_CLASS } from "./site-announcement";

/**
 * The announcement's markdown, loaded only when one shows. Every block renders
 * inline, so the text runs as one paragraph that the callout can clamp to two
 * lines.
 */
export function SiteAnnouncementMarkdown({ content }: { content: string }) {
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={INLINE_COMPONENTS}>
      {content}
    </ReactMarkdown>
  );
}

function InlineBlock({ children }: { children?: ReactNode }) {
  return <span>{children} </span>;
}

function Emphasis({ children }: { children?: ReactNode }) {
  return <span className="font-medium">{children} </span>;
}

const INLINE_COMPONENTS: Components = {
  p: InlineBlock,
  ul: InlineBlock,
  ol: InlineBlock,
  li: InlineBlock,
  blockquote: InlineBlock,
  pre: InlineBlock,
  h1: Emphasis,
  h2: Emphasis,
  h3: Emphasis,
  h4: Emphasis,
  h5: Emphasis,
  h6: Emphasis,
  strong: ({ children }) => <span className="font-medium">{children}</span>,
  a: ({ href, children }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={ANNOUNCEMENT_LINK_CLASS}
    >
      {children}
    </a>
  ),
};
