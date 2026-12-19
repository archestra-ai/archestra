"use client";

import { useCallback, useState } from "react";
import {
  UnsavedChangesDialog,
  useBeforeUnloadWhileDirty,
  useGuardedInAppNavigation,
} from "@/components/unsaved-changes-guard";
import { useRouter } from "@/lib/navigation";

/**
 * Asks before leaving a record's page with unsaved changes: for a link in the
 * app (the breadcrumb, the sidebar) it shows the app's "Discard unsaved
 * changes?" dialog, and for a reload or a closed tab the browser's own prompt.
 */
export function UnsavedPageGuard({ isDirty }: { isDirty: boolean }) {
  const router = useRouter();
  const [pendingHref, setPendingHref] = useState<string | null>(null);
  const onRequestNavigate = useCallback((href: string) => {
    setPendingHref(href);
  }, []);
  useGuardedInAppNavigation({ isDirty, onRequestNavigate });
  useBeforeUnloadWhileDirty(isDirty);
  return (
    <UnsavedChangesDialog
      open={pendingHref !== null}
      onKeepEditing={() => setPendingHref(null)}
      onDiscard={() => {
        const href = pendingHref;
        setPendingHref(null);
        if (href) router.push(href);
      }}
    />
  );
}
