"use client";

import { ClientRedirect } from "@/components/client-redirect";

export default function NewOauthClientPage() {
  return <ClientRedirect to="/settings/oauth-clients?create=1" />;
}
