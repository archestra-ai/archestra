"use client";

import { useCallback, useState } from "react";
import { Button } from "@/components/kit/button";
import { Dialog } from "@/components/kit/dialog";
import {
  useBeforeUnloadWhileDirty,
  useGuardedInAppNavigation,
} from "@/components/unsaved-changes-guard";
import { useRouter } from "@/lib/navigation";

/**
 * Asks before leaving a page with unsaved changes. A link in the app (the
 * breadcrumb, the sidebar) opens "Leave without saving?", naming what would be
 * lost; a reload or a closed tab gets the browser's own prompt.
 */
export function UnsavedPageGuard({
  changes,
  onSave,
}: {
  /** The names of the changed sections, as the Save bar lists them. */
  changes: string[];
  onSave: () => void;
}) {
  const isDirty = changes.length > 0;
  const router = useRouter();
  const [pendingHref, setPendingHref] = useState<string | null>(null);
  const onRequestNavigate = useCallback((href: string) => {
    setPendingHref(href);
  }, []);
  useGuardedInAppNavigation({ isDirty, onRequestNavigate });
  useBeforeUnloadWhileDirty(isDirty);
  return (
    <Dialog
      open={pendingHref !== null}
      onOpenChange={(open) => {
        if (!open) setPendingHref(null);
      }}
      title="Leave without saving?"
      description={`Your changes to ${joinNames(changes)} will be lost.`}
      size="sm"
      footer={
        <>
          <Button
            type="button"
            onClick={() => {
              const href = pendingHref;
              setPendingHref(null);
              if (href) router.push(href);
            }}
          >
            Leave
          </Button>
          <Button
            variant="primary"
            type="button"
            onClick={() => {
              setPendingHref(null);
              onSave();
            }}
          >
            Stay and save
          </Button>
        </>
      }
    />
  );
}

function joinNames(names: string[]) {
  if (names.length <= 1) return names[0] ?? "this page";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
