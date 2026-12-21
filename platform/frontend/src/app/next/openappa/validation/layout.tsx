"use client";

import { type ReactNode, useState } from "react";
import {
  OpenAppaHeaderModeContext,
  OpenAppaPageActionSlotContext,
  OpenAppaPageHeaderSlotsContext,
} from "@/app/openappa/_parts/openappa-page-action";
import { ValidationProvider } from "@/app/openappa/validation/_parts/validation-context";
import { ValidationRunnerProvider } from "@/app/openappa/validation/_parts/validation-runner";
import { PageBar } from "@/components/kit/page-header";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { usePathname } from "@/lib/navigation";
import {
  GUARDRAILS_HREF,
  GuardrailsColumn,
  GuardrailsPage,
} from "../_parts/guardrails-page";

const LIST_HREF = `${GUARDRAILS_HREF}/validation`;

/**
 * /next: Guardrails validations. The list is a Guardrails tab; a file, the
 * run history and a new validation are pages under it, with a back pill.
 * Their content draws its name, state and actions into this page's bar and
 * title through the slots the Guardrails pages share.
 */
export default function NextValidationLayout({
  children,
}: {
  children: ReactNode;
}) {
  return (
    <ValidationProvider>
      <ValidationRunnerProvider>
        <ValidationShell>{children}</ValidationShell>
      </ValidationRunnerProvider>
    </ValidationProvider>
  );
}

function ValidationShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [actionSlot, setActionSlot] = useState<HTMLDivElement | null>(null);
  const [titleSlot, setTitleSlot] = useState<HTMLSpanElement | null>(null);
  const [statusSlot, setStatusSlot] = useState<HTMLSpanElement | null>(null);
  const [descriptionSlot, setDescriptionSlot] =
    useState<HTMLSpanElement | null>(null);
  const list = pathname === LIST_HREF;
  const isNew = pathname === `${LIST_HREF}/new`;
  usePageTitle(
    isNew
      ? "Add validation"
      : pathname === `${LIST_HREF}/history`
        ? "Validation run history"
        : list
          ? null
          : "Validation",
  );
  const actions = (
    <div ref={setActionSlot} className="flex items-center gap-2 empty:hidden" />
  );
  const content = (
    <OpenAppaPageHeaderSlotsContext.Provider
      value={{
        title: titleSlot,
        status: statusSlot,
        description: descriptionSlot,
      }}
    >
      <OpenAppaPageActionSlotContext.Provider value={actionSlot}>
        {/* The shell picks its header by the URL; pages need not ask. */}
        <OpenAppaHeaderModeContext.Provider value={ignoreMode}>
          {children}
        </OpenAppaHeaderModeContext.Provider>
      </OpenAppaPageActionSlotContext.Provider>
    </OpenAppaPageHeaderSlotsContext.Provider>
  );
  if (list)
    return (
      <GuardrailsPage tab="validation" actions={actions}>
        {content}
      </GuardrailsPage>
    );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        back={{ label: "Validations", href: LIST_HREF }}
        actions={actions}
      />
      <GuardrailsColumn>
        <header className="flex flex-col gap-2">
          <h1 className="flex min-w-0 flex-wrap items-center gap-2 text-2xl leading-8 font-medium text-strong">
            {isNew ? <span>Add validation</span> : <span ref={setTitleSlot} />}
            <span
              ref={setStatusSlot}
              className="flex items-center text-sm empty:hidden"
            />
          </h1>
          <span
            ref={setDescriptionSlot}
            className="text-sm text-muted-foreground empty:hidden"
          />
        </header>
        {content}
      </GuardrailsColumn>
    </div>
  );
}

function ignoreMode() {}
