"use client";

import { ErrorBoundary } from "@/app/_parts/error-boundary";
import dynamic from "@/lib/dynamic";

const RoleCreatePage = dynamic(() =>
  // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
  import("@/components/roles/role-create-page.ee").then((m) => ({
    default: m.RoleCreatePage,
  })),
);
void RoleCreatePage.preload?.().catch(() => {});

export default function NewRolePage() {
  return (
    <ErrorBoundary>
      <RoleCreatePage />
    </ErrorBoundary>
  );
}
