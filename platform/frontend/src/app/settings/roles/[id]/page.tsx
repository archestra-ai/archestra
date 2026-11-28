"use client";

import { ErrorBoundary } from "@/app/_parts/error-boundary";
import dynamic from "@/lib/dynamic";
import { useParams } from "@/lib/navigation";

const RoleDetailPage = dynamic(() =>
  // biome-ignore lint/style/noRestrictedImports: dual-licensed at request time
  import("@/components/roles/role-detail-page.ee").then((m) => ({
    default: m.RoleDetailPage,
  })),
);

export default function RolePage() {
  const { id } = useParams<{ id: string }>();
  return (
    <ErrorBoundary>
      <RoleDetailPage roleId={id} />
    </ErrorBoundary>
  );
}
