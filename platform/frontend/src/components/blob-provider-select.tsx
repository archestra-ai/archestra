"use client";

import { Plus } from "lucide-react";
import {
  BlobProviderLogo,
  blobProviderLocation,
} from "@/components/blob-provider-logo";
import { SearchableSelect } from "@/components/ui/searchable-select";
import type { BlobProvider } from "@/lib/blob-provider.query";

/** The value of the "Add blob provider" row; never a provider's id. */
const ADD_PROVIDER = "__add_blob_provider__";

/**
 * Pick one of the organization's blob providers: each row shows the type's
 * logo, the name and where it writes. With `onAddProvider`, the first row
 * adds a provider instead of picking one.
 */
export function BlobProviderSelect({
  providers,
  value,
  onValueChange,
  onAddProvider,
  noneOption,
  id,
  ariaLabel,
  "aria-describedby": ariaDescribedBy,
  placeholder = "Pick a blob provider",
  disabled,
  className,
}: {
  providers: BlobProvider[];
  value: string;
  onValueChange: (value: string) => void;
  /** Opens the add-blob-provider dialog; shown as the first row. */
  onAddProvider?: () => void;
  /** A choice that is no provider (e.g. "Don't archive"), under the add row. */
  noneOption?: { value: string; label: string };
  id?: string;
  ariaLabel: string;
  "aria-describedby"?: string;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}) {
  const pinnedItems = [
    ...(onAddProvider
      ? [
          {
            value: ADD_PROVIDER,
            label: "Add blob provider",
            content: (
              <span className="flex items-center gap-2">
                <Plus className="h-4 w-4 shrink-0" />
                Add blob provider
              </span>
            ),
          },
        ]
      : []),
    ...(noneOption ? [noneOption] : []),
  ];

  return (
    <SearchableSelect
      id={id}
      ariaLabel={ariaLabel}
      aria-describedby={ariaDescribedBy}
      className={className}
      showSearch={providers.length > 6}
      disabled={disabled}
      placeholder={placeholder}
      value={value}
      onValueChange={(next) => {
        if (next === ADD_PROVIDER) onAddProvider?.();
        else onValueChange(next);
      }}
      pinnedItems={pinnedItems}
      items={providers.map((provider) => ({
        value: provider.id,
        label: provider.name,
        content: (
          <span className="flex min-w-0 items-center gap-2">
            <BlobProviderLogo type={provider.type} />
            <span className="flex min-w-0 flex-col">
              <span className="truncate">{provider.name}</span>
              <span className="truncate font-mono text-xs text-muted-foreground">
                {blobProviderLocation(provider).uri}
              </span>
            </span>
          </span>
        ),
        selectedContent: (
          <span className="flex min-w-0 items-center gap-2">
            <BlobProviderLogo type={provider.type} />
            <span className="truncate">{provider.name}</span>
          </span>
        ),
      }))}
    />
  );
}
