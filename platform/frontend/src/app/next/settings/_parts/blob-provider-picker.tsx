"use client";

import { Plus } from "lucide-react";
import { useState } from "react";
import { BlobProviderDialog } from "@/app/settings/blob-providers/_parts/blob-provider-dialog";
import {
  BlobProviderLogo,
  blobProviderLocation,
} from "@/components/blob-provider-logo";
import { Select, type SelectOption } from "@/components/kit/select";
import { useBlobProviders } from "@/lib/blob-provider.query";

/**
 * Picks one of the organization's blob providers, or a choice that is no
 * provider (`none`: "Database", "Don't archive"). The last option adds a
 * provider in the blob provider dialog and picks it once it saves.
 */
export function BlobProviderPicker({
  value,
  onValueChange,
  none,
  addHeading,
  disabled,
  "aria-label": ariaLabel,
  className,
}: {
  /** A blob provider's id, or `none.value`. */
  value: string;
  onValueChange: (value: string) => void;
  none: { value: string; label: string; description?: string };
  /** Why the provider is being added, as the dialog's title and sentence. */
  addHeading: { title: string; description: string };
  disabled?: boolean;
  "aria-label": string;
  className?: string;
}) {
  const { data: providers = [] } = useBlobProviders();
  const [adding, setAdding] = useState(false);
  const options: SelectOption[] = [
    { value: none.value, label: none.label, description: none.description },
    ...providers.map((provider) => ({
      value: provider.id,
      label: provider.name,
      description: blobProviderLocation(provider).uri,
      icon: <BlobProviderLogo type={provider.type} />,
    })),
    { value: ADD_PROVIDER, label: "Add blob provider", icon: <Plus /> },
  ];
  return (
    <>
      <Select
        aria-label={ariaLabel}
        className={className}
        options={options}
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if (next === ADD_PROVIDER) setAdding(true);
          else onValueChange(next);
        }}
      />
      <BlobProviderDialog
        open={adding}
        onOpenChange={setAdding}
        provider={null}
        addHeading={addHeading}
        onSaved={(provider) => onValueChange(provider.id)}
      />
    </>
  );
}

// === Internal helpers

/** The option that adds a provider; never a provider's id. */
const ADD_PROVIDER = "__add_blob_provider__";
