"use client";

import Link from "@/components/link";
import { usePathname } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { APPEARANCE_PAGES } from "./appearance-pages";

export function AppearancePagesRow() {
  const pathname = usePathname();
  return (
    <nav
      aria-label="Appearance pages"
      className="flex flex-wrap gap-1 lg:hidden"
    >
      {APPEARANCE_PAGES.map((page) => {
        const active =
          pathname.endsWith(`/${page.id}`) ||
          (page.id === "branding" && pathname === "/settings/appearance");
        return (
          <Link
            key={page.id}
            href={`/settings/appearance/${page.id}`}
            aria-current={active ? "page" : undefined}
            className={cn(
              "rounded-md px-2 py-1.5 text-xs transition-colors",
              active
                ? "bg-accent font-medium text-accent-foreground"
                : "text-muted-foreground hover:bg-accent/50",
            )}
          >
            {page.label}
          </Link>
        );
      })}
    </nav>
  );
}
