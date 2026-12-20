// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import {
  type PermissionSubject,
  parsePermissionSubjectKey,
  permissionSubjectKey,
  type ScopedResource,
} from "@archestra/shared";
import { useState } from "react";
import {
  type FilterCategory,
  type FilterListOption,
  FilterSearchList,
  summarizeSelection,
} from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import { useSession } from "@/lib/auth/auth.query";
import {
  groupPermissionRecipients,
  permissionRecipientLabel,
} from "@/lib/permission-recipients";
import {
  type PermissionRecipient,
  usePermissionRecipients,
} from "@/lib/resource-permissions.query";

/**
 * The "Shared with" and "Owner" filters as categories of a `FilterBar`.
 *
 * "Shared with" keeps objects whose own grants reach any picked recipient
 * (everyone in the organization, a role, a team, a person, a service
 * account); its value is `permissionSubjectKey` tokens. "Owner" keeps
 * objects authored by any picked person; its value is user ids.
 */
export function useSubjectFilterCategory({
  kind,
  resource,
  value,
  onChange,
  visible,
}: {
  kind: "sharedWith" | "owner";
  resource: ScopedResource;
  value: string[];
  /** Receives the new selection; an empty list clears the filter. */
  onChange: (value: string[]) => void;
  visible: boolean;
}): FilterCategory {
  const peopleOnly = kind === "owner";
  const { data: session } = useSession();
  const meId = session?.user?.id;
  // Names of every recipient seen so far, so a picked one keeps its name in
  // the chip after the panel closes or a new search drops it.
  const [known, setKnown] = useState<Map<string, string>>(new Map());
  const names = value.map((key) =>
    peopleOnly && key === meId ? "Me" : known.get(key),
  );
  const summary = names.every((name) => name !== undefined)
    ? summarizeSelection(names as string[])
    : `${value.length} ${peopleOnly ? (value.length === 1 ? "person" : "people") : "selected"}`;

  return {
    id: kind,
    label: peopleOnly ? "Owner" : "Shared with",
    summary: value.length > 0 ? summary : "Anyone",
    active: value.length > 0,
    visible,
    onClear: () => onChange([]),
    panel: (
      <SubjectPanel
        resource={resource}
        peopleOnly={peopleOnly}
        value={value}
        onChange={onChange}
        onSeen={(options) =>
          setKnown((current) => {
            if (options.every((option) => current.has(option.value)))
              return current;
            const next = new Map(current);
            for (const option of options) next.set(option.value, option.label);
            return next;
          })
        }
      />
    ),
  };
}

// ===

/** The panel body; mounted only while open, so a closed filter fetches nothing. */
function SubjectPanel({
  resource,
  peopleOnly,
  value,
  onChange,
  onSeen,
}: {
  resource: ScopedResource;
  peopleOnly: boolean;
  value: string[];
  onChange: (value: string[]) => void;
  onSeen: (options: FilterListOption[]) => void;
}) {
  const [query, setQuery] = useState("");
  const { data: session } = useSession();
  const me = session?.user;
  const recipients = usePermissionRecipients({
    resource,
    scope: "*",
    query,
    enabled: true,
  });

  const toOption = (recipient: PermissionRecipient): FilterListOption => {
    const isMe = peopleOnly && recipient.subject.id === me?.id;
    return {
      value: peopleOnly
        ? recipient.subject.id
        : permissionSubjectKey(recipient.subject),
      label: isMe ? "Me" : permissionRecipientLabel(recipient),
      description: recipient.email,
    };
  };
  const meOption =
    peopleOnly && me
      ? toOption({
          subject: { type: "user", id: me.id },
          name: me.name,
          email: me.email,
        })
      : null;
  const results = (recipients.data ?? []).filter(
    (recipient) => !peopleOnly || recipient.subject.type === "user",
  );
  const seen = new Map<string, FilterListOption>();
  for (const recipient of results) {
    const option = toOption(recipient);
    seen.set(option.value, option);
  }
  if (meOption) seen.set(meOption.value, meOption);

  const selected = new Set(value);
  const term = query.trim().toLowerCase();
  const showMe =
    !!meOption &&
    !selected.has(meOption.value) &&
    (!term ||
      "me".includes(term) ||
      `${me?.name ?? ""} ${me?.email ?? ""}`.toLowerCase().includes(term));
  const unpicked = results.filter((recipient) => {
    const option = toOption(recipient);
    return !selected.has(option.value) && option.value !== meOption?.value;
  });
  const options: FilterListOption[] = [
    ...value.map((key) => ({
      ...(seen.get(key) ?? fallbackOption({ key, peopleOnly })),
      group: "Selected",
    })),
    ...(showMe && meOption ? [meOption] : []),
    ...groupPermissionRecipients(unpicked).flatMap((group) =>
      group.recipients.map((recipient) => ({
        ...toOption(recipient),
        group: peopleOnly ? undefined : group.label,
      })),
    ),
  ];

  return (
    <FilterSearchList
      options={options}
      values={value}
      placeholder={peopleOnly ? "Search people" : "Search recipients"}
      onSearchChange={setQuery}
      loading={recipients.isLoading}
      emptyText={query ? "No matches." : "Nobody to pick."}
      error={
        recipients.isError ? (
          <LoadError
            variant="inline"
            title="Could not load recipients"
            error={recipients.error}
            onRetry={() => void recipients.refetch()}
          />
        ) : undefined
      }
      onSelect={(key) => {
        const option = seen.get(key);
        if (option) onSeen([option]);
        onChange(
          selected.has(key)
            ? value.filter((each) => each !== key)
            : [...value, key],
        );
      }}
    />
  );
}

/** A picked value from a bookmarked URL whose recipient was not loaded yet. */
function fallbackOption({
  key,
  peopleOnly,
}: {
  key: string;
  peopleOnly: boolean;
}): FilterListOption {
  const subject: PermissionSubject = (!peopleOnly &&
    parsePermissionSubjectKey(key)) || { type: "user", id: key };
  return {
    value: key,
    label: permissionRecipientLabel({ subject, name: subject.id }),
  };
}
