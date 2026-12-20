"use client";

import { Fingerprint, Workflow } from "lucide-react";
import Link from "@/components/link";
import { usePathname } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";

/**
 * The two kinds of identity provider: the ones people sign in with, and the
 * token issuers workloads and agents sign in with.
 */
const IDENTITY_PROVIDER_PAGES = [
  {
    href: "/settings/identity-providers",
    label: "Single Sign-On",
    Icon: Fingerprint,
  },
  {
    href: "/settings/identity-providers/workload-identity",
    label: "Workload Identity",
    Icon: Workflow,
  },
] as const;

/**
 * The same pages as a row, for widths where the settings sidebar is a
 * scrolling strip without room for its subnav.
 */
export function IdentityProviderPagesRow() {
  const pathname = usePathname();
  return (
    <nav
      aria-label="Identity provider pages"
      className="flex flex-wrap gap-1 lg:hidden"
    >
      {IDENTITY_PROVIDER_PAGES.map(({ href, label }) => (
        <Link
          key={href}
          href={href}
          aria-current={pathname === href ? "page" : undefined}
          className={cn(
            "rounded-md px-2 py-1.5 text-xs transition-colors",
            pathname === href
              ? "bg-accent font-medium text-accent-foreground"
              : "text-muted-foreground hover:bg-accent/50",
          )}
        >
          {label}
        </Link>
      ))}
    </nav>
  );
}
