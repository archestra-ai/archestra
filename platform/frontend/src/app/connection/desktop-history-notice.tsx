"use client";

import { DocsPage } from "@archestra/shared";
import { TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { ExternalDocsLink } from "@/components/external-docs-link";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { getFrontendDocsUrl } from "@/lib/docs/docs";

/** Anthropic's list of what third-party mode lacks, Claude.ai sync among it. */
const ANTHROPIC_DIFFERENCES_URL =
  "https://claude.com/docs/third-party/claude-desktop/feature-matrix#key-differences-from-claude-enterprise";

/**
 * The note before a Claude Desktop setup that includes the LLM proxy: new
 * conversations stay on this computer.
 *
 * One run of text, read in order: the fact, how to keep sync (naming the
 * page's own control), then Learn more, which opens Anthropic's own statement
 * of the limit. Every link sits inside that run, so none of them reads as
 * belonging to the controls around the note.
 *
 * A note, not an alert: it is a fact about the setup, on the page from its
 * first paint, and must not interrupt a screen reader.
 */
export function DesktopHistoryNotice({
  keepSync,
  size = "sm",
  withReturnGuidance,
  className,
}: {
  /** How to leave the proxy out, naming this page's own control. */
  keepSync: ReactNode;
  /** The size of the text around the note. */
  size?: "xs" | "sm";
  /** Adds the way back to standard Desktop, for the step that applies it. */
  withReturnGuidance?: boolean;
  className?: string;
}) {
  return (
    <InlineNotice role="note" plain size={size} className={className}>
      <TriangleAlert />
      <InlineNoticeText>
        <span className="font-medium">
          New conversations stay on this computer.
        </span>{" "}
        <span>They do not sync with Claude.ai or your other devices.</span>{" "}
        <span>{keepSync}</span>{" "}
        <ExternalDocsLink
          href={ANTHROPIC_DIFFERENCES_URL}
          className="underline underline-offset-4"
        >
          Learn more
        </ExternalDocsLink>
        {withReturnGuidance && <ReturnGuidance />}
      </InlineNoticeText>
    </InlineNotice>
  );
}

/**
 * How to return to standard Desktop: the docs, or the steps themselves where
 * white-labeling hides the docs.
 */
function ReturnGuidance() {
  const revertDocsUrl = getFrontendDocsUrl(
    DocsPage.PlatformClaudeDesktopExample,
    "revert",
  );
  return revertDocsUrl ? (
    <span className="mt-1 block">
      <ExternalDocsLink
        href={revertDocsUrl}
        className="underline underline-offset-4"
      >
        How to return to standard Claude Desktop
      </ExternalDocsLink>
    </span>
  ) : (
    <span className="mt-1 block">
      To return to standard Claude Desktop, choose Anthropic sign-in on
      Desktop&apos;s sign-in screen and use your original Claude account. If
      Desktop hides that option, contact your administrator. See{" "}
      <ExternalDocsLink
        href="https://claude.com/docs/third-party/claude-desktop/installation#single-machine-setup"
        showIcon={false}
        className="underline underline-offset-4"
      >
        Claude&apos;s setup instructions
      </ExternalDocsLink>
      .
    </span>
  );
}
