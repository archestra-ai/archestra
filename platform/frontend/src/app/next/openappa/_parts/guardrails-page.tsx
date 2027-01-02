"use client";

import type { ReactNode } from "react";
import { useOpenAppaSetupState } from "@/app/openappa/_parts/use-openappa-setup-state";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { cn } from "@/lib/utils/tailwind";

type GuardrailsTab = "overview" | "policy" | "batteries" | "validation";

export const GUARDRAILS_HREF = "/next/openappa";

const TABS: { value: GuardrailsTab; label: string; href: string }[] = [
  { value: "overview", label: "Overview", href: GUARDRAILS_HREF },
  { value: "policy", label: "Policy", href: `${GUARDRAILS_HREF}/policy` },
  {
    value: "batteries",
    label: "Batteries",
    href: `${GUARDRAILS_HREF}/batteries`,
  },
  {
    value: "validation",
    label: "Validations",
    href: `${GUARDRAILS_HREF}/validation`,
  },
];

/**
 * A Guardrails page: "All guardrails" with its pages as tabs in the page bar,
 * then the content column. Until a policy is saved the Overview is only its
 * first step, so it shows no tabs; neither does a reader of MCP servers'
 * rules alone, who has only the Policy page.
 */
export function GuardrailsPage({
  tab,
  actions,
  children,
}: {
  tab: GuardrailsTab;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const { data: canReadPolicy } = useHasPermissions({
    guardrailsPolicy: ["read"],
  });
  const { isFresh } = useOpenAppaSetupState();
  usePageTitle(
    tab === "overview"
      ? "All guardrails"
      : (TABS.find((each) => each.value === tab)?.label ?? "Guardrails"),
  );
  const showTabs = canReadPolicy && !(tab === "overview" && isFresh === true);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title="All guardrails"
        tabs={
          showTabs
            ? { items: TABS, value: tab, "aria-label": "Guardrails pages" }
            : undefined
        }
        actions={actions}
      />
      <GuardrailsColumn>{children}</GuardrailsColumn>
    </div>
  );
}

/** The content column of a Guardrails page, sections 32px apart. */
export function GuardrailsColumn({ children }: { children: ReactNode }) {
  return (
    <div className={cn(PAGE_COLUMN_CLASS, "flex flex-col gap-8 pt-8")}>
      {children}
    </div>
  );
}
