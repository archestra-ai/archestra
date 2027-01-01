import { MonitorSmartphone } from "lucide-react";
import type { ComponentProps } from "react";
import { EmptyCard } from "@/components/kit/empty-card";
import { useConnectedDevices } from "@/lib/connected-device.query";
import { DiscoveryView } from "./discovery-view";

/**
 * The first run as this app's view of the local app shows it. The sessions are
 * on the person's computer, so none can start until that one is online. The
 * way to connect it from here is not built yet.
 */
export function LocalViewFirstRun(props: ComponentProps<typeof DiscoveryView>) {
  const devices = useConnectedDevices();
  if (devices.isPending) return null;
  if (
    props.firstRun.kind === "starting" &&
    !devices.data?.some((device) => device.online)
  )
    return (
      <EmptyCard
        icon={MonitorSmartphone}
        title="Waiting for your device"
        description="Coming soon: connect or reconnect it here."
      />
    );
  return <DiscoveryView {...props} />;
}
