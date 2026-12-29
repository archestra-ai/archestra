"use client";

import { API_KEY_MAX_NAME_LENGTH } from "@archestra/shared";
import { Loader2 } from "lucide-react";
import { useState } from "react";
import { ExpirationDateTimeField } from "@/components/expiration-date-time-field";
import { Button } from "@/components/kit/button";
import { CodeBlock } from "@/components/kit/copy-button";
import { Dialog } from "@/components/kit/dialog";
import { Field, Input } from "@/components/kit/field";
import {
  getApiKeyExpirationError,
  isApiKeyExpirationDateDisabled,
} from "@/components/settings/api-keys-card.utils";
import { useCreateApiKey } from "@/lib/api-key.query";
import { formatDate } from "@/lib/utils/date-time";

/**
 * Create a personal API key: an optional name and expiry, then the key
 * itself, shown once to copy. Mounted only while open, so closing forgets
 * the form and the key.
 */
export function CreateApiKeyDialog({ onClose }: { onClose: () => void }) {
  const create = useCreateApiKey();
  const [name, setName] = useState("");
  const [expiresAt, setExpiresAt] = useState<Date | null>(null);
  const [errors, setErrors] = useState<{ name?: string; expiresAt?: string }>(
    {},
  );
  const [createdKey, setCreatedKey] = useState<string | null>(null);

  const submit = async () => {
    // One key per opening: Enter pressed twice, or after the key shows,
    // makes nothing more.
    if (create.isPending || createdKey) return;
    const next = {
      name:
        name.length > API_KEY_MAX_NAME_LENGTH
          ? `Use at most ${API_KEY_MAX_NAME_LENGTH} characters.`
          : undefined,
      expiresAt: getApiKeyExpirationError(expiresAt) ?? undefined,
    };
    setErrors(next);
    if (next.name || next.expiresAt) return;
    const expiresIn = expiresAt
      ? Math.max(1, Math.floor((expiresAt.getTime() - Date.now()) / 1000))
      : null;
    try {
      const created = await create.mutateAsync({
        name: name.trim() || undefined,
        expiresIn: expiresIn && !Number.isNaN(expiresIn) ? expiresIn : null,
      });
      if (created) setCreatedKey(created.key);
    } catch {
      // The mutation already said what went wrong.
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={createdKey ? "API key created" : "Create API key"}
      description={
        createdKey
          ? "Copy it now. It won't be shown again after you close this."
          : undefined
      }
      onSubmit={createdKey ? undefined : () => void submit()}
      footer={
        createdKey ? (
          <Button type="button" variant="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button type="button" onClick={onClose} disabled={create.isPending}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={create.isPending}>
              {create.isPending && (
                <Loader2 aria-hidden className="animate-spin" />
              )}
              <span>Create key</span>
            </Button>
          </>
        )
      }
    >
      {createdKey ? (
        <CodeBlock code={createdKey} label="API key" />
      ) : (
        <div className="grid gap-4">
          <Field label="Name" optional error={errors.name}>
            <Input
              value={name}
              placeholder="CI token"
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          <div className="grid gap-2">
            {/* The app's expiry picker, until the kit has a date field. */}
            <ExpirationDateTimeField
              value={expiresAt}
              onChange={(value) => {
                setErrors((current) => ({ ...current, expiresAt: undefined }));
                setExpiresAt(value);
              }}
              disabledDate={isApiKeyExpirationDateDisabled}
              noExpirationText="Never expires"
              formatExpiration={(value) =>
                value ? formatDate({ date: new Date(value).toISOString() }) : ""
              }
            />
            {errors.expiresAt && (
              <p role="alert" className="text-xs text-danger">
                {errors.expiresAt}
              </p>
            )}
          </div>
        </div>
      )}
    </Dialog>
  );
}
