"use client";

import { allGuardrailsUrl, PLACEHOLDER_PAGES } from "@/app/_parts/main-nav";
import { PlaceholderPage } from "@/app/_parts/placeholder-page";
import { useNavPermissionMap } from "@/app/_parts/use-settings-area-access";
import { Button } from "@/components/kit/button";
import Link from "@/components/link";

/** The built Guardrails pages are in All settings; the bar links to them. */
export default function GuardrailsPlaceholderPage() {
  const { title, icon } = PLACEHOLDER_PAGES.guardrails;
  const allHref = allGuardrailsUrl(useNavPermissionMap() ?? {});
  return (
    <PlaceholderPage
      title={title}
      icon={icon}
      actions={
        allHref && (
          <Button variant="ghost" asChild>
            <Link href={allHref}>
              <span>All guardrails</span>
            </Link>
          </Button>
        )
      }
    />
  );
}
