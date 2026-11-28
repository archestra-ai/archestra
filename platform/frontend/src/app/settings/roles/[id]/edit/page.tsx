"use client";

import { ErrorBoundary } from "@/app/_parts/error-boundary";
import dynamic from "@/lib/dynamic";
import { useParams } from "@/lib/navigation";

const RoleEditPage = dynamic(() =>
  // biome-ignore lint/style/noRestrictedImports: dual-licensed at request time
  import("@/components/roles/role-edit-page.ee").then((m) => ({
    default: m.RoleEditPage,
  })),
);

export default function EditRolePage() {
  const { id } = useParams<{ id: string }>();
  return (
    <ErrorBoundary>
      <RoleEditPage roleId={id} />
    </ErrorBoundary>
  );
}
