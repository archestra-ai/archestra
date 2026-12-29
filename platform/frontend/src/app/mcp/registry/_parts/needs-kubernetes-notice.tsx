"use client";

import { TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";

/**
 * A saved setting that Docker cannot apply. The server does not start while it
 * is there, and nothing here can edit it, so the one thing offered is to
 * remove it.
 */
export function NeedsKubernetesNotice({
  setting,
  onRemove,
  disabled,
  hint,
}: {
  setting: string;
  onRemove: () => void;
  disabled?: boolean;
  /** Why it cannot be removed right now. */
  hint?: string;
}) {
  return (
    <InlineNotice
      action={
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={onRemove}
          disabled={disabled}
          aria-label={`Remove ${setting}`}
        >
          Remove
        </Button>
      }
    >
      <TriangleAlert />
      <span className="font-medium">{setting}</span>
      <InlineNoticeText>
        This setting needs Kubernetes, so servers that use it don't start on
        Docker.{hint && ` ${hint}`}
      </InlineNoticeText>
    </InlineNotice>
  );
}
