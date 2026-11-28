"use client";

import dynamic from "next/dynamic";
import { ErrorBoundary } from "@/app/_parts/error-boundary";

const RoleCreatePage = dynamic(() =>
  // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
  import("@/components/roles/role-create-page.ee").then((m) => ({
    default: m.RoleCreatePage,
  })),
);

export default function NewRolePage() {
  return (
    <ErrorBoundary>
      <RoleCreatePage />
    </ErrorBoundary>
  );
}
