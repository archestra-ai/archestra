"use client";

import { ErrorBoundary } from "@/app/_parts/error-boundary";
import { useParams } from "@/lib/navigation";
import { OAuthClientEditPage } from "../../_parts/oauth-client-edit-page";

export default function EditOauthClientPage() {
  const { id } = useParams<{ id: string }>();
  return (
    <ErrorBoundary>
      <OAuthClientEditPage oauthClientId={id} />
    </ErrorBoundary>
  );
}
