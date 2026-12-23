"use client";
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.

import { useRef, useState } from "react";
import { AdvancedSection } from "@/components/advanced-section";
import {
  RunAsField,
  RunAsSummary,
} from "@/components/scheduled-tasks/run-as-field";
import { StandardFormDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  useCreateWebhookTrigger,
  useUpdateWebhookTrigger,
  type WebhookSignatureScheme,
  type WebhookTrigger,
} from "@/lib/webhook-trigger.query";
import {
  changedValues,
  fieldsToText,
  filtersToText,
  parseFields,
  parseFilters,
  parseGraceMinutes,
  parseNames,
  parseSeconds,
  SIGNATURE_SCHEMES,
} from "./webhook-trigger-form.utils";

type FormState = {
  name: string;
  signatureScheme: WebhookSignatureScheme;
  secret: string;
  signatureHeader: string;
  signaturePrefix: string;
  timestampHeader: string;
  deliveryIdHeader: string;
  instructions: string;
  fields: string;
  filters: string;
  groupFields: string;
  cooldownSeconds: string;
  dedupWindowSeconds: string;
  previousSecretMinutes: string;
};

function initialState(trigger: WebhookTrigger | null): FormState {
  return {
    name: trigger?.name ?? "",
    signatureScheme: trigger?.signatureScheme ?? "standard_webhooks",
    secret: "",
    signatureHeader: trigger?.hmac?.signatureHeader ?? "",
    signaturePrefix: trigger?.hmac?.signaturePrefix ?? "",
    timestampHeader: trigger?.hmac?.timestampHeader ?? "",
    deliveryIdHeader: trigger?.hmac?.deliveryIdHeader ?? "",
    instructions: trigger?.instructions ?? "",
    fields: trigger ? fieldsToText(trigger.fields) : "",
    filters: trigger ? filtersToText(trigger.filters) : "",
    groupFields: trigger?.groupFields.join(", ") ?? "",
    cooldownSeconds: trigger?.cooldownSeconds?.toString() ?? "",
    dedupWindowSeconds: trigger?.dedupWindowSeconds?.toString() ?? "",
    previousSecretMinutes: "",
  };
}

export function WebhookTriggerDialog({
  agentId,
  trigger,
  open,
  onOpenChange,
}: {
  agentId: string;
  /** The trigger to edit; null creates one. */
  trigger: WebhookTrigger | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [form, setForm] = useState(() => initialState(trigger));
  const [serviceAccountId, setServiceAccountId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);
  const create = useCreateWebhookTrigger();
  const update = useUpdateWebhookTrigger();
  const isPending = create.isPending || update.isPending;
  const isEditing = trigger !== null;
  const schemeChanged =
    isEditing && form.signatureScheme !== trigger.signatureScheme;
  const scheme = SIGNATURE_SCHEMES.find(
    (option) => option.value === form.signatureScheme,
  );
  const isHmac = form.signatureScheme === "hmac_sha256";
  const patch = (next: Partial<FormState>) =>
    setForm((current) => ({ ...current, ...next }));

  const isValid =
    form.name.trim().length > 0 &&
    form.instructions.trim().length > 0 &&
    (!isHmac || form.signatureHeader.trim().length > 0) &&
    (!schemeChanged || form.secret.trim().length > 0);

  const onSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isValid || submitting.current) return;
    const fields = parseFields(form.fields);
    const filters = parseFilters(form.filters);
    const cooldown = parseSeconds(form.cooldownSeconds);
    const dedup = parseSeconds(form.dedupWindowSeconds);
    // Not offered when the scheme changes, so not read then either.
    const grace = schemeChanged
      ? ({ ok: true, value: 0 } as const)
      : parseGraceMinutes(form.previousSecretMinutes);
    if (!fields.ok || !filters.ok || !cooldown.ok || !dedup.ok || !grace.ok) {
      const failed = [fields, filters, cooldown, dedup, grace].find(
        (parsed) => !parsed.ok,
      );
      setError(failed && !failed.ok ? failed.error : null);
      return;
    }
    const secret = form.secret.trim();
    const config = {
      name: form.name.trim(),
      instructions: form.instructions,
      fields: fields.value,
      filters: filters.value,
      groupFields: parseNames(form.groupFields),
      cooldownSeconds: cooldown.value,
      dedupWindowSeconds: dedup.value,
      hmac: isHmac
        ? {
            signatureHeader: form.signatureHeader.trim().toLowerCase(),
            signaturePrefix: form.signaturePrefix.trim() || null,
            timestampHeader: form.timestampHeader.trim().toLowerCase() || null,
            deliveryIdHeader:
              form.deliveryIdHeader.trim().toLowerCase() || null,
          }
        : null,
    };
    submitting.current = true;
    setError(null);
    try {
      if (trigger) {
        await update.mutateAsync({
          id: trigger.id,
          // Only what changed, so saving an untouched value never counts
          // as a change to what the trigger runs.
          body: {
            ...changedValues(config, trigger),
            ...(schemeChanged ? { signatureScheme: form.signatureScheme } : {}),
            ...(secret ? { secret } : {}),
            ...(secret && !schemeChanged
              ? { previousSecretValidSeconds: grace.value }
              : {}),
          },
        });
      } else {
        await create.mutateAsync({
          ...config,
          agentId,
          signatureScheme: form.signatureScheme,
          ...(secret ? { secret } : {}),
          ...(serviceAccountId ? { serviceAccountId } : {}),
        });
      }
      onOpenChange(false);
    } catch {
      // The mutation already showed the error; the dialog stays open.
    } finally {
      submitting.current = false;
    }
  };

  return (
    <StandardFormDialog
      open={open}
      onOpenChange={(next) => {
        if (!submitting.current) onOpenChange(next);
      }}
      title={isEditing ? "Edit webhook trigger" : "New webhook trigger"}
      description="Each signed event posted to its URL starts a run of this agent."
      preventCloseOnEscape={isPending}
      preventCloseOnInteractOutside={isPending}
      size="medium"
      onSubmit={onSubmit}
      bodyClassName="space-y-4"
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            disabled={isPending}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={isPending || !isValid}>
            {isPending ? "Saving…" : isEditing ? "Save" : "Create"}
          </Button>
        </>
      }
    >
      {error && (
        <InlineNotice variant="error">
          <InlineNoticeText>{error}</InlineNoticeText>
        </InlineNotice>
      )}
      <div className="space-y-2">
        <Label htmlFor="webhook-trigger-name">Name</Label>
        <Input
          id="webhook-trigger-name"
          autoComplete="off"
          data-1p-ignore="true"
          value={form.name}
          onChange={(e) => patch({ name: e.target.value })}
          placeholder="Production errors"
          maxLength={200}
        />
      </div>

      <div className="space-y-2">
        <Label htmlFor="webhook-trigger-scheme">Signature format</Label>
        <Select
          value={form.signatureScheme}
          onValueChange={(value) =>
            patch({ signatureScheme: value as WebhookSignatureScheme })
          }
        >
          <SelectTrigger id="webhook-trigger-scheme" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SIGNATURE_SCHEMES.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {isHmac && (
        <div className="space-y-2">
          <Label htmlFor="webhook-trigger-signature-header">
            Signature header
          </Label>
          <Input
            id="webhook-trigger-signature-header"
            autoComplete="off"
            className="font-mono text-xs"
            value={form.signatureHeader}
            onChange={(e) => patch({ signatureHeader: e.target.value })}
            placeholder="x-signature"
            maxLength={100}
          />
        </div>
      )}

      <div className="space-y-2">
        <Label htmlFor="webhook-trigger-secret">Signing secret</Label>
        <p
          id="webhook-trigger-secret-description"
          className="text-xs text-muted-foreground"
        >
          {scheme?.secretHint}{" "}
          {isEditing && !schemeChanged ? (
            <span>Leave empty to keep the current one.</span>
          ) : schemeChanged ? (
            <span>A new format needs its own secret.</span>
          ) : (
            <span>Without one, the trigger stays disabled.</span>
          )}
        </p>
        <Input
          id="webhook-trigger-secret"
          type="password"
          autoComplete="off"
          data-1p-ignore="true"
          aria-describedby="webhook-trigger-secret-description"
          value={form.secret}
          onChange={(e) => patch({ secret: e.target.value })}
        />
      </div>

      {/* A replaced secret cannot outlive a format change: the sender signed the old way. */}
      {isEditing &&
        form.secret.trim() &&
        trigger.hasSecret &&
        !schemeChanged && (
          <div className="space-y-2">
            <Label htmlFor="webhook-trigger-grace">
              Keep the old secret working for (minutes)
            </Label>
            <Input
              id="webhook-trigger-grace"
              inputMode="numeric"
              value={form.previousSecretMinutes}
              onChange={(e) => patch({ previousSecretMinutes: e.target.value })}
              placeholder="0"
            />
          </div>
        )}

      {trigger?.serviceAccountId ? (
        <RunAsSummary serviceAccountId={trigger.serviceAccountId} />
      ) : (
        !isEditing && (
          <RunAsField
            value={serviceAccountId}
            onValueChange={setServiceAccountId}
            open={open}
          />
        )
      )}

      <div className="space-y-2">
        <Label htmlFor="webhook-trigger-instructions">Instructions</Label>
        <Textarea
          id="webhook-trigger-instructions"
          autoComplete="off"
          data-1p-ignore="true"
          value={form.instructions}
          onChange={(e) => patch({ instructions: e.target.value })}
          placeholder="What should the agent do with each event?"
          rows={5}
        />
      </div>

      <div className="space-y-2">
        <Label htmlFor="webhook-trigger-fields">Fields</Label>
        <p
          id="webhook-trigger-fields-description"
          className="text-xs text-muted-foreground"
        >
          Values copied from the payload into the run, one{" "}
          <code>name = /json/pointer</code> per line. The agent sees only these.
        </p>
        <Textarea
          id="webhook-trigger-fields"
          aria-describedby="webhook-trigger-fields-description"
          className="font-mono text-xs"
          value={form.fields}
          onChange={(e) => patch({ fields: e.target.value })}
          placeholder="issueId = /data/issue/id"
          rows={3}
        />
      </div>

      <AdvancedSection>
        {isHmac && (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="webhook-trigger-signature-prefix">
                  Signature prefix
                </Label>
                <Input
                  id="webhook-trigger-signature-prefix"
                  autoComplete="off"
                  className="font-mono text-xs"
                  value={form.signaturePrefix}
                  onChange={(e) => patch({ signaturePrefix: e.target.value })}
                  placeholder="None"
                  maxLength={32}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="webhook-trigger-delivery-id-header">
                  Delivery ID header
                </Label>
                <Input
                  id="webhook-trigger-delivery-id-header"
                  autoComplete="off"
                  className="font-mono text-xs"
                  value={form.deliveryIdHeader}
                  onChange={(e) => patch({ deliveryIdHeader: e.target.value })}
                  placeholder="None"
                  maxLength={100}
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="webhook-trigger-timestamp-header">
                Timestamp header
              </Label>
              <p
                id="webhook-trigger-timestamp-header-description"
                className="text-xs text-muted-foreground"
              >
                Set it if the sender signs <code>timestamp:body</code>. Old
                requests are then refused.
              </p>
              <Input
                id="webhook-trigger-timestamp-header"
                aria-describedby="webhook-trigger-timestamp-header-description"
                autoComplete="off"
                className="font-mono text-xs"
                value={form.timestampHeader}
                onChange={(e) => patch({ timestampHeader: e.target.value })}
                placeholder="None"
                maxLength={100}
              />
            </div>
          </>
        )}
        <div className="space-y-2">
          <Label htmlFor="webhook-trigger-filters">Filters</Label>
          <p
            id="webhook-trigger-filters-description"
            className="text-xs text-muted-foreground"
          >
            Only events matching every line start a run, one{" "}
            <code>/json/pointer = value, value</code> per line.
          </p>
          <Textarea
            id="webhook-trigger-filters"
            aria-describedby="webhook-trigger-filters-description"
            className="font-mono text-xs"
            value={form.filters}
            onChange={(e) => patch({ filters: e.target.value })}
            placeholder="/action = created, unresolved"
            rows={3}
          />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="webhook-trigger-cooldown">Cooldown (seconds)</Label>
            <Input
              id="webhook-trigger-cooldown"
              inputMode="numeric"
              value={form.cooldownSeconds}
              onChange={(e) => patch({ cooldownSeconds: e.target.value })}
              placeholder="None"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="webhook-trigger-group">Cooldown per field</Label>
            <Input
              id="webhook-trigger-group"
              value={form.groupFields}
              onChange={(e) => patch({ groupFields: e.target.value })}
              placeholder="Whole trigger"
            />
          </div>
        </div>
        <div className="space-y-2">
          <Label htmlFor="webhook-trigger-dedup">
            Ignore repeats within (seconds)
          </Label>
          <p
            id="webhook-trigger-dedup-description"
            className="text-xs text-muted-foreground"
          >
            For formats without a delivery id: an event whose field values match
            a recent one is ignored.
          </p>
          <Input
            id="webhook-trigger-dedup"
            inputMode="numeric"
            aria-describedby="webhook-trigger-dedup-description"
            value={form.dedupWindowSeconds}
            onChange={(e) => patch({ dedupWindowSeconds: e.target.value })}
            placeholder="None"
          />
        </div>
      </AdvancedSection>
    </StandardFormDialog>
  );
}
