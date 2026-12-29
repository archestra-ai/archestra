// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import type { PermissionSubject, ScopedResource } from "@archestra/shared";
import { useEffect, useState } from "react";
import { useDebouncedValue } from "@/lib/hooks/use-debounced-value";
import { useListboxNavigation } from "@/lib/hooks/use-listbox-navigation";
import { groupPermissionRecipients } from "@/lib/permission-recipients";
import {
  type PermissionRecipient,
  usePermissionRecipients,
} from "@/lib/resource-permissions.query";

/**
 * What "Add access" does, whatever draws it: search the recipients the
 * viewer may add, leave out those already on the list, and hand the picked
 * one to `onPick`. The kit's add row and the create form's add button both
 * draw from it.
 */
export function useRecipientPicker({
  resource,
  scope,
  existingSubjects,
  disabled,
  onPick,
}: {
  resource: ScopedResource;
  scope?: string;
  existingSubjects: PermissionSubject[];
  disabled: boolean;
  onPick: (recipient: PermissionRecipient) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const query = useDebouncedValue(search, 250);
  const recipients = usePermissionRecipients({
    resource,
    scope,
    query,
    enabled: !disabled,
    exclude: existingSubjects,
  });
  const existing = new Set(existingSubjects.map(subjectKey));
  const available = (recipients.data ?? []).filter(
    (recipient) => !existing.has(subjectKey(recipient.subject)),
  );
  const exhausted =
    recipients.isSuccess &&
    !recipients.isFetching &&
    !search &&
    !query &&
    available.length === 0;
  useEffect(() => {
    if (exhausted) setOpen(false);
  }, [exhausted]);
  const groups = groupPermissionRecipients(available);
  const searching = recipients.isLoading || query !== search;
  const options = searching ? [] : groups.flatMap((group) => group.recipients);

  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) setSearch("");
  };
  const pick = (key: string) => {
    const recipient = options.find(
      (entry) => subjectKey(entry.subject) === key,
    );
    if (!recipient) return;
    onPick(recipient);
    changeOpen(false);
  };
  const navigation = useListboxNavigation({
    open,
    onOpenChange: changeOpen,
    values: options.map((recipient) => subjectKey(recipient.subject)),
    onSelect: pick,
  });
  return {
    open,
    changeOpen,
    search,
    setSearch,
    recipients,
    exhausted,
    groups,
    searching,
    navigation,
    pick,
  };
}

/** One short muted note beside a recipient's name in the picker. */
export function recipientNote(recipient: PermissionRecipient) {
  if (recipient.subject.type === "organization")
    return "current and future members";
  if (recipient.subject.type === "role") return "role";
  return recipient.email ?? "";
}

export function subjectKey(subject: PermissionSubject) {
  return `${subject.type}:${subject.id}`;
}
