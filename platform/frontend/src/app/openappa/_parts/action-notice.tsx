"use client";

import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  InlineNotice,
  InlineNoticeBody,
  InlineNoticeText,
} from "@/components/ui/inline-notice";

/**
 * The blue notice for what Guardrails waits on, with the one button that
 * acts on it: Finish setup for the Git sync setup, Show progress for the
 * environments' pull request. A title, one short sentence under it, and the
 * button on the right.
 */
export function ActionNotice({
  icon,
  title,
  text,
  action,
}: {
  icon: ReactNode;
  title: string;
  text: ReactNode;
  /** Absent for who may not act on it: they read the same notice. */
  action?: { label: string; onClick: () => void };
}) {
  return (
    <InlineNotice variant="info" className="gap-x-3">
      {icon}
      <InlineNoticeBody>
        <span className="font-medium">{title}</span>
        <InlineNoticeText>{text}</InlineNoticeText>
      </InlineNoticeBody>
      {action ? (
        <Button
          type="button"
          size="xs"
          variant="outline"
          className="ml-auto"
          data-slot="inline-notice-action"
          onClick={action.onClick}
        >
          <span>{action.label}</span>
        </Button>
      ) : null}
    </InlineNotice>
  );
}
