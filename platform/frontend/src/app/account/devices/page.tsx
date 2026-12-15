"use client";

import { CONNECTED_APPS_ANCHOR } from "@/app/account/_parts/connected-apps-card";
import Link from "@/components/link";
import { DevicesCard } from "./_parts/devices-card";

export default function AccountDevicesPage() {
  return (
    <div className="space-y-4">
      <DevicesCard />
      <p className="text-sm text-muted-foreground">
        <span>Apps and agents that are signed in as you are under </span>
        <Link
          href={`/account/sessions#${CONNECTED_APPS_ANCHOR}`}
          className="underline underline-offset-4"
        >
          Connected apps
        </Link>
        <span>.</span>
      </p>
    </div>
  );
}
