"use client";

import { ErrorBoundary } from "@/app/_parts/error-boundary";
import { useParams } from "@/lib/navigation";
import { OAuthClientDetailPage } from "../_parts/oauth-client-detail-page";

export default function OauthClientPage() {
  const { id } = useParams<{ id: string }>();
  return (
    <ErrorBoundary>
      <OAuthClientDetailPage oauthClientId={id} />
    </ErrorBoundary>
  );
}
