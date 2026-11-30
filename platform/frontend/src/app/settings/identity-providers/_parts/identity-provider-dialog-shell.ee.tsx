"use client";

import {
  getIdentityProviderDialogNavButtonTestId,
  type IdentityProviderFormValues,
} from "@archestra/shared";
import { AlertCircle, IdCard } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import {
  type SubmitHandler,
  type UseFormReturn,
  useFormState,
} from "react-hook-form";
import { TabbedDialogShell } from "@/components/tabbed-dialog-shell";
import { Form } from "@/components/ui/form";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { listIdentityProviderFormIssues } from "./identity-provider-form-validation.ee";

export type IdentityProviderDialogSection =
  | "general"
  | "service-provider-metadata"
  | "attribute-mapping"
  | "enterprise-managed-credentials"
  | "role-mapping"
  | "team-sync";

export interface IdentityProviderDialogNavItem {
  id: IdentityProviderDialogSection;
  label: string;
  status?: string;
}

interface IdentityProviderDialogShellProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  providerLabel: string;
  form: UseFormReturn<IdentityProviderFormValues>;
  activeSection: IdentityProviderDialogSection;
  navItems: IdentityProviderDialogNavItem[];
  onActiveSectionChange: (section: IdentityProviderDialogSection) => void;
  onSubmit: SubmitHandler<IdentityProviderFormValues>;
  children: ReactNode;
  footer: ReactNode;
  sidebarFooter?: ReactNode;
}

export function IdentityProviderDialogShell({
  open,
  onOpenChange,
  title,
  description,
  providerLabel,
  form,
  activeSection,
  navItems,
  onActiveSectionChange,
  onSubmit,
  children,
  footer,
  sidebarFooter,
}: IdentityProviderDialogShellProps) {
  // Closing a half-filled provider form (Esc, outside click, X, Cancel) asks
  // before it drops what was typed.
  const { isDirty, errors } = useFormState({ control: form.control });
  // A section that is not on screen can hold the field that stops the save,
  // so each section with a refused field is marked in the section list.
  const sectionOf = (section: IdentityProviderDialogSection) =>
    navItems.some((item) => item.id === section) ? section : "general";
  const issues = listIdentityProviderFormIssues(errors).map((issue) => ({
    ...issue,
    section: sectionOf(issue.section),
  }));
  // The summary appears once a save is refused and then follows the fields:
  // it counts and names what is still wrong, and goes when nothing is.
  const [saveRefused, setSaveRefused] = useState(false);
  const firstIssue = saveRefused ? issues[0] : undefined;
  // The field a refused save moves to. Kept apart from the summary: focus
  // moves once per refusal, not each time a field is fixed.
  const [focusTarget, setFocusTarget] = useState<{
    path: (typeof issues)[number]["path"];
    section: IdentityProviderDialogSection;
  } | null>(null);
  const issueCountBySection = new Map<IdentityProviderDialogSection, number>();
  for (const { section } of issues) {
    issueCountBySection.set(
      section,
      (issueCountBySection.get(section) ?? 0) + 1,
    );
  }
  const markedNavItems = navItems.map((item) => {
    const count = issueCountBySection.get(item.id) ?? 0;
    return count > 0
      ? {
          ...item,
          invalid: true,
          status: `${count} ${count === 1 ? "field" : "fields"} to fix`,
        }
      : item;
  });
  useEffect(() => {
    if (!open || issues.length === 0) setSaveRefused(false);
    if (open) return;
    setFocusTarget(null);
  }, [open, issues.length]);
  useEffect(() => {
    if (focusTarget?.section === activeSection)
      form.setFocus(focusTarget.path, { shouldSelect: true });
  }, [focusTarget, activeSection, form]);
  const handleSubmit = form.handleSubmit(
    (data, event) => {
      setSaveRefused(false);
      setFocusTarget(null);
      return onSubmit(data, event);
    },
    (errors) => {
      const refused = listIdentityProviderFormIssues(errors)[0];
      if (!refused) return;
      const section = sectionOf(refused.section);
      setSaveRefused(true);
      setFocusTarget({ path: refused.path, section });
      onActiveSectionChange(section);
    },
  );
  const issueSection =
    navItems.find((item) => item.id === firstIssue?.section)?.label ??
    "provider settings";
  return (
    <TabbedDialogShell
      open={open}
      onOpenChange={onOpenChange}
      isDirty={isDirty}
      title={title}
      description={description}
      sidebarLabel={providerLabel}
      sidebarDescription="Identity provider"
      sidebarIcon={<IdCard className="h-4 w-4 text-muted-foreground" />}
      activeSection={activeSection}
      navItems={markedNavItems}
      onActiveSectionChange={onActiveSectionChange}
      onSubmit={handleSubmit}
      footer={footer}
      sidebarFooter={sidebarFooter}
      getNavItemTestId={getIdentityProviderDialogNavButtonTestId}
      wrapForm={(formContent) => <Form {...form}>{formContent}</Form>}
    >
      {firstIssue && (
        <InlineNotice
          variant="error"
          role="alert"
          aria-live="polite"
          className="mb-4"
        >
          <AlertCircle />
          <span className="font-medium">Could not save provider.</span>
          <InlineNoticeText>
            {issues.length > 1
              ? `${issues.length} fields need fixing. The first is in ${issueSection}: ${firstIssue.message}`
              : `Fix the error in ${issueSection}: ${firstIssue.message}`}
          </InlineNoticeText>
        </InlineNotice>
      )}
      {children}
    </TabbedDialogShell>
  );
}
