import { Button } from "@/components/kit/button";
import { Notice } from "@/components/kit/notice";

/** A saved setting Docker cannot apply; all there is to do is remove it. */
export function NeedsKubernetes({
  setting,
  onRemove,
  disabled,
}: {
  setting: string;
  onRemove: () => void;
  disabled: boolean;
}) {
  return (
    <Notice
      tone="warning"
      title={setting}
      action={
        <Button
          type="button"
          size="sm"
          onClick={onRemove}
          disabled={disabled}
          aria-label={`Remove ${setting}`}
        >
          Remove
        </Button>
      }
    >
      This setting needs Kubernetes, so servers here don't start on Docker.
    </Notice>
  );
}
