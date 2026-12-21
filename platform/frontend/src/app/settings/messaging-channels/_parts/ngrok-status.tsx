import { CopyButton } from "@/components/copy-button";
import { Button as KitButton } from "@/components/kit/button";
import { CopyButton as KitCopyButton } from "@/components/kit/copy-button";
import { Button } from "@/components/ui/button";
import { useDisconnectNgrok } from "@/lib/chatops/chatops-config.query";
import { InlineCode } from "./channel-layout";
import { useChannelVariant } from "./channel-variant.context";

/**
 * Shows the active ngrok tunnel's public URL with a Stop control. Rendered in
 * the "reachable from the Internet" setup step once a tunnel is connected.
 */
export function NgrokStatus({ domain }: { domain: string }) {
  const disconnect = useDisconnectNgrok();
  const url = `https://${domain.replace(/^https?:\/\//, "")}`;
  if (useChannelVariant() === "kit") {
    return (
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden
            className="size-2 shrink-0 rounded-full bg-success"
          />
          <span className="truncate">
            Tunnel active at <InlineCode>{url}</InlineCode>
          </span>
          <KitCopyButton read={url} label="Copy tunnel URL" />
        </div>
        <KitButton
          variant="secondary"
          size="sm"
          className="shrink-0"
          disabled={disconnect.isPending}
          onClick={() => disconnect.mutate()}
        >
          {disconnect.isPending ? "Stopping…" : "Stop"}
        </KitButton>
      </div>
    );
  }

  return (
    <div className="flex items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-2">
        <span className="size-2 shrink-0 rounded-full bg-green-500" />
        <span className="truncate">
          Tunnel active at <InlineCode>{url}</InlineCode>
        </span>
        <CopyButton text={url} />
      </div>
      <Button
        variant="outline"
        size="sm"
        className="shrink-0"
        disabled={disconnect.isPending}
        onClick={() => disconnect.mutate()}
      >
        {disconnect.isPending ? "Stopping…" : "Stop"}
      </Button>
    </div>
  );
}
