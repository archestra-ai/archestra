"use client";

import { ConnectedAppsCard } from "@/app/account/_parts/connected-apps-card";
import { SessionsCard } from "@/app/account/_parts/sessions-card";

export default function AccountSessionsPage() {
  return (
    <div className="space-y-10">
      <SessionsCard />
      <ConnectedAppsCard />
    </div>
  );
}
