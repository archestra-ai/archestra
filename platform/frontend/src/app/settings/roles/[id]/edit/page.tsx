"use client";

import { ErrorBoundary } from "@/app/_parts/error-boundary";
import dynamic from "@/lib/dynamic";
import { useParams } from "@/lib/navigation";

const RoleEditPage = dynamic(() =>
  // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
  import("@/components/roles/role-edit-page.ee").then((m) => ({
    default: m.RoleEditPage,
  })),
);
void RoleEditPage.preload?.().catch(() => {});

export default function EditRolePage() {
  const { id } = useParams<{ id: string }>();
  return (
    <ErrorBoundary>
      <RoleEditPage roleId={id} />
    </ErrorBoundary>
  );
}
