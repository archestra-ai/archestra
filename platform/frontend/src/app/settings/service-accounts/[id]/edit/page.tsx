"use client";

import { ErrorBoundary } from "@/app/_parts/error-boundary";
import { useParams } from "@/lib/navigation";
import { ServiceAccountEditPage } from "../../_parts/service-account-edit-page";

export default function EditServiceAccountPage() {
  const { id } = useParams<{ id: string }>();
  return (
    <ErrorBoundary>
      <ServiceAccountEditPage serviceAccountId={id} />
    </ErrorBoundary>
  );
}
