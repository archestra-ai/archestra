"use client";

import { CheckCircle2, TriangleAlert } from "lucide-react";
import Link from "@/components/link";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
import { PageLayout } from "@/components/page-layout";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Skeleton } from "@/components/ui/skeleton";
import { useSession } from "@/lib/auth/auth.query";
import {
  useDecideDesktopDeviceSignIn,
  useDesktopDeviceSignIn,
  useDesktopDevices,
} from "@/lib/desktop-device.query";
import {
  DEVICES_HREF,
  desktopServerStartLabel,
  ownDesktopMcpServers,
} from "@/lib/mcp/desktop-mcp";
import { useMcpRegistryIssueIndex } from "@/lib/mcp/mcp-registry.query";
import { useSearchParams } from "@/lib/navigation";
import { followLoopbackRedirect } from "@/lib/utils/loopback-redirect";

export default function DeviceApprovalPage() {
  const searchParams = useSearchParams();
  const requestId = searchParams.get("request") ?? "";
  // The program that asked sends the browser back here with how it ended.
  const result = searchParams.get("result");
  const request = useDesktopDeviceSignIn(requestId);
  const decision = useDecideDesktopDeviceSignIn(requestId);
  const decide = (choice: "approve" | "deny") =>
    decision.mutate(
      { decision: choice },
      {
        onSuccess: (answer) => {
          // For the page the program sends this tab back to.
          rememberDeviceName(request.data?.deviceName ?? null);
          // The program that asked finishes the sign-in, or stops waiting.
          followLoopbackRedirect(answer?.redirectTo);
        },
      },
    );
  const status =
    decision.data?.status ??
    (result === "approved" || result === "denied" ? result : null);

  return (
    <PageLayout
      maxWidth="wizard"
      title="Link a device"
      description="The MCP bridge on a device asks to be linked to your account."
    >
      <div className="max-w-xl rounded-lg border">
        {status ? (
          <output className="block space-y-3 p-5 text-sm">
            {status === "approved" ? (
              <ConnectedNextSteps
                deviceName={request.data?.deviceName ?? rememberedDeviceName()}
              />
            ) : (
              <InlineNotice variant="neutral">
                <span>Sign-in denied. The device is not linked.</span>
              </InlineNotice>
            )}
          </output>
        ) : request.isError || !requestId ? (
          <div className="p-5">
            <InlineNotice variant="error" role="alert">
              <TriangleAlert aria-hidden />
              <InlineNoticeText>
                This sign-in request is unavailable or expired. Start the MCP
                bridge again.
              </InlineNoticeText>
            </InlineNotice>
          </div>
        ) : !request.data ? (
          <div className="space-y-3 p-5" aria-busy>
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-5 w-72" />
            <Skeleton className="h-8 w-40" />
          </div>
        ) : (
          <>
            <div className="space-y-1 p-5 text-sm">
              <p>
                <span className="font-medium">{request.data.deviceName}</span>
                <span> asks to be linked to your account.</span>
              </p>
              <p className="text-muted-foreground">
                Approve only if you just started the MCP bridge on that device.
              </p>
            </div>
            <div className="flex flex-wrap gap-2 border-t bg-muted/20 px-5 py-3">
              <Button
                size="sm"
                disabled={decision.isPending}
                onClick={() => decide("approve")}
              >
                Link this device
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={decision.isPending}
                onClick={() => decide("deny")}
              >
                Deny
              </Button>
            </div>
          </>
        )}
      </div>
    </PageLayout>
  );
}

/**
 * After the approval: the program in the terminal hands over to the MCP
 * bridge in the background, which starts the servers the user added.
 */
function ConnectedNextSteps({ deviceName }: { deviceName: string | null }) {
  const { data: session } = useSession();
  const { data: issueIndex } = useMcpRegistryIssueIndex();
  const { data: devices } = useDesktopDevices();
  const servers = ownDesktopMcpServers({
    catalogItems: issueIndex?.catalogItems,
    servers: issueIndex?.servers,
    viewerId: session?.user?.id,
  });
  const reported = new Map(
    (devices?.[0]?.servers ?? []).map((server) => [
      server.catalogId,
      server.state,
    ]),
  );
  const device = deviceName ?? "your device";

  return (
    <>
      <p className="flex items-center gap-2 font-medium">
        <CheckCircle2 aria-hidden className="size-4 shrink-0 text-green-600" />
        <span>Your device is linked.</span>
      </p>
      <p className="text-muted-foreground">
        The MCP bridge now runs in the background. You can close this page.
      </p>
      {servers.length > 0 ? (
        <div className="space-y-1.5">
          <p>
            <span>The MCP servers you connected start on </span>
            <span className="font-medium">{device}</span>
            <span>:</span>
          </p>
          <ul className="space-y-1 rounded-md border px-3 py-2">
            {servers.map((server) => (
              <li
                key={server.catalogId}
                className="flex min-w-0 items-center gap-2"
              >
                <McpCatalogIcon
                  icon={server.icon}
                  catalogId={server.catalogId}
                  size={15}
                />
                <span className="min-w-0 flex-1 truncate">{server.name}</span>
                {/* What the device reports: a server it did not report yet
                    is starting. */}
                <span className="shrink-0 text-xs text-muted-foreground">
                  {desktopServerStartLabel(reported.get(server.catalogId))}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-muted-foreground">
          <span>Connect MCP servers from your device in the </span>
          <Link href="/mcp/registry" className="underline">
            MCP registry
          </Link>
          <span>, and they start there.</span>
        </p>
      )}
      <p className="text-muted-foreground">
        <span>See your device on the </span>
        <Link href={DEVICES_HREF} className="underline">
          Connect page
        </Link>
        <span>.</span>
      </p>
    </>
  );
}

/** The device this tab linked, kept for the page the program sends it back to. */
function rememberDeviceName(name: string | null): void {
  try {
    if (name) sessionStorage.setItem(LINKED_DEVICE_KEY, name);
  } catch {
    // The page then says "your device".
  }
}

function rememberedDeviceName(): string | null {
  try {
    return sessionStorage.getItem(LINKED_DEVICE_KEY);
  } catch {
    return null;
  }
}

const LINKED_DEVICE_KEY = "devices:linked-device";
