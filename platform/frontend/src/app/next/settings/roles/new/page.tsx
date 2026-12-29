"use client";

import { Skeleton } from "@/components/kit/skeleton";
import dynamic from "@/lib/dynamic";

const RolePage = dynamic(
  () =>
    // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
    import("../_parts/role-page.ee").then((m) => ({ default: m.RolePage })),
  { loading: () => <Skeleton className="h-64 w-full" /> },
);

/** /next: a new role, on the role's own page. */
export default function NewRolePage() {
  return <RolePage />;
}
