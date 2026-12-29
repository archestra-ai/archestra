"use client";

import { Bot, CircleDashed } from "lucide-react";
import type { ReactNode } from "react";
import { SearchableSelect } from "@/components/ui/searchable-select";
import type { ServiceAccount } from "@/lib/service-account.query";

/**
 * The one service-account picker. Every place that picks a service account
 * uses this, so the options look the same everywhere, and the same as the
 * team and user pickers: a searchable, scrolling list whose rows show a round
 * icon, the name, and a muted subtitle (the description, else the roles), so
 * similarly named accounts can be told apart.
 */
export function ServiceAccountSelect({
  id,
  ariaLabel,
  value,
  onValueChange,
  accounts,
  noneOption,
  placeholder = "Select a service account",
  className,
  disabled,
  "aria-describedby": ariaDescribedBy,
}: {
  id?: string;
  ariaLabel?: string;
  /** The account's id, or null for the none option. */
  value: string | null;
  onValueChange: (serviceAccountId: string | null) => void;
  accounts: ServiceAccountOption[];
  /** A standing choice that picks no account, pinned above the results. */
  noneOption?: { label: string; description?: string; icon?: ReactNode };
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  "aria-describedby"?: string;
}) {
  const known = accounts.some((account) => account.id === value);
  return (
    <SearchableSelect
      id={id}
      ariaLabel={ariaLabel}
      aria-describedby={ariaDescribedBy}
      value={value ?? (noneOption ? NONE : "")}
      onValueChange={(next) => onValueChange(next === NONE ? null : next)}
      placeholder={placeholder}
      searchPlaceholder="Search service accounts"
      emptyMessage="No matching service accounts."
      className={className}
      disabled={disabled}
      pinnedItems={
        noneOption
          ? [
              {
                value: NONE,
                label: noneOption.label,
                content: (
                  <ServiceAccountRow
                    icon={
                      noneOption.icon ?? (
                        <CircleDashed className="size-3" aria-hidden />
                      )
                    }
                    name={noneOption.label}
                    subtitle={noneOption.description}
                  />
                ),
                selectedContent: (
                  <ServiceAccountChip
                    icon={
                      noneOption.icon ?? (
                        <CircleDashed className="size-2.5" aria-hidden />
                      )
                    }
                    name={noneOption.label}
                  />
                ),
              },
            ]
          : undefined
      }
      items={[
        ...accounts.map(buildItem),
        // Keep a saved choice readable when it is no longer in the list.
        ...(value && !known
          ? [{ value, label: "Current service account (unavailable)" }]
          : []),
      ]}
    />
  );
}

/**
 * A service account as one row: round icon, name, muted subtitle. The
 * picker's option, and the read-only display of a chosen account.
 */
export function ServiceAccountRow({
  name,
  subtitle,
  icon = <Bot className="size-3" aria-hidden />,
}: {
  name: string;
  subtitle?: string | null;
  icon?: ReactNode;
}) {
  return (
    <div className="flex min-h-8 min-w-0 items-center gap-2">
      <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted">
        {icon}
      </span>
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm font-medium">{name}</span>
        {subtitle && (
          <span className="truncate text-xs text-muted-foreground">
            {subtitle}
          </span>
        )}
      </div>
    </div>
  );
}

/** The account's subtitle: its description, else its roles. */
export function describeServiceAccount(
  account: Pick<ServiceAccount, "description" | "role">,
): string | undefined {
  const description = account.description?.trim();
  if (description) return description;
  return account.role
    ? `Roles: ${account.role.split(",").join(", ")}`
    : undefined;
}

type ServiceAccountOption = Pick<
  ServiceAccount,
  "id" | "name" | "description" | "role"
>;

// ===

const NONE = "__none__";

function buildItem(account: ServiceAccountOption) {
  return {
    value: account.id,
    label: account.name,
    searchText: `${account.name} ${account.description ?? ""} ${account.role ?? ""}`,
    content: (
      <ServiceAccountRow
        name={account.name}
        subtitle={describeServiceAccount(account)}
      />
    ),
    selectedContent: (
      <ServiceAccountChip
        icon={<Bot className="size-2.5" aria-hidden />}
        name={account.name}
      />
    ),
  };
}

function ServiceAccountChip({ icon, name }: { icon: ReactNode; name: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-muted">
        {icon}
      </span>
      <span className="truncate">{name}</span>
    </div>
  );
}
