"use client";

import { DocsPage, type SupportedProvider } from "@archestra/shared";
import {
  MODEL_POOL_RETRY_DEFAULTS,
  MODEL_POOL_RETRY_LIMITS,
  type ModelPoolRetrySettings,
} from "@archestra/shared/model-pool-retries";
import { ChevronDown } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { useWatch } from "react-hook-form";
import {
  getRetryValue,
  isValidSeconds,
  MAX_SECONDS,
  type PoolForm,
  type PoolOptions,
  type PoolTiming,
  type RetryKey,
  type SavedMember,
  withRetryValue,
} from "@/app/llm/model-pools/_parts/pool-form";
import { Button } from "@/components/kit/button";
import { Field, Input } from "@/components/kit/field";
import { ProviderIcon } from "@/components/provider-icon";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import { cn } from "@/lib/utils/tailwind";

/** Failover timing a pool uses when its own is blank. */
const DEFAULT_STREAM_TIMEOUT_SECONDS = 30;
const DEFAULT_COOLDOWN_SECONDS = 30;
const MAX_RETRY_AFTER_SECONDS = 60;

const ERROR_TYPES = [
  ["connectionError", "Connection errors"],
  ["timeoutError", "Timeouts"],
  ["rateLimitError", "Rate limits (429)"],
  ["internalServerError", "Server errors (5xx)"],
] as const;

const LIMITS: Record<RetryKey, { min: number; max: number }> = {
  ...MODEL_POOL_RETRY_LIMITS,
  connectionError: MODEL_POOL_RETRY_LIMITS.numRetries,
  timeoutError: MODEL_POOL_RETRY_LIMITS.numRetries,
  rateLimitError: MODEL_POOL_RETRY_LIMITS.numRetries,
  internalServerError: MODEL_POOL_RETRY_LIMITS.numRetries,
};

const OVERRIDE_KEYS = ["numRetries", "initialDelayMs", "maxDelayMs"] as const;
type OverrideKey = (typeof OVERRIDE_KEYS)[number];
const OVERRIDE_LABELS: Record<OverrideKey, string> = {
  numRetries: "Retries",
  initialDelayMs: "Initial delay",
  maxDelayMs: "Maximum delay",
};

/**
 * Everything about what happens when a member fails: timeouts and cooldown,
 * retries (with counts by error type), and each member's own retries. Blank
 * fields keep the default their placeholder shows.
 */
export function FailoverFields({
  form,
  options,
  disabled,
  savedMembers,
}: {
  form: PoolForm;
  options: PoolOptions;
  disabled: boolean;
  savedMembers: SavedMember[];
}) {
  const settings = useWatch({ control: form.control, name: "retrySettings" });
  const members = useWatch({ control: form.control, name: "members" });
  const setRetry = (key: RetryKey, value: number | undefined) =>
    form.setValue("retrySettings", withRetryValue(settings, key, value), {
      shouldDirty: true,
    });
  const retries = settings?.numRetries ?? MODEL_POOL_RETRY_DEFAULTS.numRetries;

  return (
    <div className="flex flex-col gap-8">
      <Group
        title="Timeouts"
        docs={{ anchor: "when-a-member-fails", label: "How failover works" }}
      >
        <div className="grid gap-4 @lg:grid-cols-3">
          <SecondsField
            form={form}
            name="streamTimeoutSeconds"
            label="Stream timeout"
            placeholder={String(DEFAULT_STREAM_TIMEOUT_SECONDS)}
            disabled={disabled}
          >
            Seconds to wait for the first chunk of a streamed response before
            moving to the next member.
          </SecondsField>
          <SecondsField
            form={form}
            name="timeoutSeconds"
            label="Timeout"
            placeholder="Auto"
            disabled={disabled}
          >
            Seconds for a full non-streamed response. Default Auto: 3 min plus 1
            s per 20 tokens the request lets the model write, up to 30 min.
          </SecondsField>
          <SecondsField
            form={form}
            name="cooldownSeconds"
            label="Cooldown"
            placeholder={String(DEFAULT_COOLDOWN_SECONDS)}
            disabled={disabled}
          >
            Minimum seconds a failed member is skipped by later requests. A
            longer Retry-After header extends it, up to{" "}
            {MAX_RETRY_AFTER_SECONDS} s or this time if longer.
          </SecondsField>
        </div>
      </Group>

      <Group
        title="Retries"
        docs={{ anchor: "retries", label: "How retries work" }}
      >
        <div className="grid gap-4 @lg:grid-cols-3">
          <RetryField
            label="Retries"
            help="Extra attempts within an order, shared by its members. 0 moves straight to the next order."
            settingKey="numRetries"
            value={settings?.numRetries}
            placeholder={String(MODEL_POOL_RETRY_DEFAULTS.numRetries)}
            disabled={disabled}
            onChange={(value) => setRetry("numRetries", value)}
          />
          <RetryField
            label="Initial delay"
            help="Wait before the first retry. It doubles on each retry."
            settingKey="initialDelayMs"
            value={settings?.initialDelayMs}
            placeholder={String(MODEL_POOL_RETRY_DEFAULTS.initialDelayMs)}
            disabled={disabled}
            onChange={(value) => setRetry("initialDelayMs", value)}
          />
          <RetryField
            label="Maximum delay"
            help="Longest wait between retries. A longer Retry-After moves to the next order instead."
            settingKey="maxDelayMs"
            value={settings?.maxDelayMs}
            belowInitial={isBelowInitial(settings)}
            placeholder={String(MODEL_POOL_RETRY_DEFAULTS.maxDelayMs)}
            disabled={disabled}
            onChange={(value) => setRetry("maxDelayMs", value)}
          />
        </div>
        <ErrorTypeFold
          policy={settings?.retryPolicy}
          inherited={retries}
          disabled={disabled}
          onChange={setRetry}
        />
      </Group>

      {members.length > 0 && (
        <Group title="Member retries">
          <p className="text-xs text-muted-foreground">
            Used when the member is the first to fail in its order. Blank uses
            the pool's value.
          </p>
          <ul className="flex flex-col divide-y divide-[color:var(--divider,var(--border))] rounded-lg border">
            {members.map((member, index) => {
              const key = options.keysById.get(member.providerApiKeyId);
              const saved = key
                ? undefined
                : savedMembers.find(
                    (entry) =>
                      entry.providerApiKeyId === member.providerApiKeyId,
                  );
              const provider = (key?.provider ?? saved?.provider) as
                | SupportedProvider
                | undefined;
              // setValue, not a registered field: a field per row would
              // outlive a removed member and shift onto the next one.
              const setValue = (settingKey: RetryKey, value?: number) =>
                form.setValue(
                  `members.${index}.retrySettings`,
                  withRetryValue(member.retrySettings, settingKey, value),
                  { shouldDirty: true },
                );
              const inherited = (settingKey: OverrideKey) =>
                String(
                  settings?.[settingKey] ??
                    MODEL_POOL_RETRY_DEFAULTS[settingKey],
                );
              return (
                <li
                  // Members have no stable id before save; the index matches
                  // the form path each input writes to.
                  // oxlint-disable-next-line react/no-array-index-key -- see above
                  key={index}
                  className="flex flex-col gap-3 p-4"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    {provider && <ProviderIcon provider={provider} />}
                    <span className="truncate font-medium text-strong">
                      {key?.name ??
                        saved?.providerApiKeyName ??
                        "Choose a provider key"}
                    </span>
                    <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
                      {member.modelId || "No model"}
                    </span>
                    <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground">
                      Order {member.priority}
                    </span>
                  </div>
                  <div className="grid gap-4 @md:grid-cols-3">
                    {OVERRIDE_KEYS.map((settingKey) => (
                      <RetryField
                        key={settingKey}
                        label={OVERRIDE_LABELS[settingKey]}
                        settingKey={settingKey}
                        value={getRetryValue(member.retrySettings, settingKey)}
                        belowInitial={
                          settingKey === "maxDelayMs" &&
                          isBelowInitial(member.retrySettings)
                        }
                        placeholder={inherited(settingKey)}
                        disabled={disabled}
                        onChange={(value) => setValue(settingKey, value)}
                      />
                    ))}
                  </div>
                  <ErrorTypeFold
                    policy={member.retrySettings?.retryPolicy}
                    inherited={
                      member.retrySettings?.numRetries ??
                      settings?.numRetries ??
                      MODEL_POOL_RETRY_DEFAULTS.numRetries
                    }
                    disabled={disabled}
                    onChange={setValue}
                  />
                </li>
              );
            })}
          </ul>
        </Group>
      )}
    </div>
  );
}

/** A named group of fields, with a docs link beside its name. */
function Group({
  title,
  docs,
  children,
}: {
  title: string;
  docs?: { anchor: string; label: string };
  children: ReactNode;
}) {
  const href = docs
    ? getFrontendDocsUrl(DocsPage.PlatformLlmProxyModelPools, docs.anchor)
    : null;
  return (
    <div className="@container flex flex-col gap-4">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 className="text-sm font-medium text-strong">{title}</h3>
        {docs && href && (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs text-link underline-offset-4 hover:underline"
          >
            {docs.label}
          </a>
        )}
      </div>
      {children}
    </div>
  );
}

function SecondsField({
  form,
  name,
  label,
  placeholder,
  disabled,
  children,
}: {
  form: PoolForm;
  name: PoolTiming;
  label: string;
  placeholder: string;
  disabled: boolean;
  /** The help tip. */
  children: ReactNode;
}) {
  const value = useWatch({ control: form.control, name });
  const valid = isValidSeconds(name, value);
  return (
    <Field
      label={label}
      help={
        <>
          {children}
          {/^\d+$/.test(placeholder) && ` Default ${placeholder} s.`} At most{" "}
          {MAX_SECONDS[name]} s.
        </>
      }
      error={valid ? null : `Use 1 to ${MAX_SECONDS[name]} s.`}
    >
      <Input
        inputMode="numeric"
        suffix="s"
        className="tabular-nums"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(event) =>
          form.setValue(name, event.target.value.replace(/\D/g, ""), {
            shouldDirty: true,
          })
        }
      />
    </Field>
  );
}

function RetryField({
  label,
  help,
  belowInitial = false,
  settingKey,
  value,
  placeholder,
  disabled,
  onChange,
}: {
  label: string;
  /** Explains the field; the tip adds its default and range. */
  help?: string;
  /** A maximum delay below the initial delay set beside it. */
  belowInitial?: boolean;
  settingKey: RetryKey;
  value: number | undefined;
  placeholder: string;
  disabled: boolean;
  onChange: (value: number | undefined) => void;
}) {
  const { min, max } = LIMITS[settingKey];
  const isDelay =
    settingKey === "initialDelayMs" || settingKey === "maxDelayMs";
  const unit = isDelay ? "ms" : "retries";
  const defaultText = isDelay ? `${placeholder} ms` : placeholder;
  const outOfRange = value !== undefined && (value < min || value > max);
  return (
    <Field
      label={label}
      help={
        help
          ? `${help} Default ${defaultText}. ${min} to ${max} ${unit}.`
          : null
      }
      error={
        outOfRange
          ? `Use ${min} to ${max}.`
          : belowInitial
            ? "Use at least the initial delay."
            : null
      }
    >
      <Input
        inputMode="numeric"
        suffix={isDelay ? "ms" : undefined}
        className="tabular-nums"
        value={value ?? ""}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(event) => {
          const digits = event.target.value.replace(/\D/g, "");
          onChange(digits === "" ? undefined : Number(digits));
        }}
      />
    </Field>
  );
}

/** Retry counts by error type, folded away unless one is set. */
function ErrorTypeFold({
  policy,
  inherited,
  disabled,
  onChange,
}: {
  policy: ModelPoolRetrySettings["retryPolicy"];
  /** What a blank count uses. */
  inherited: number;
  disabled: boolean;
  onChange: (key: RetryKey, value: number | undefined) => void;
}) {
  const [open, setOpen] = useState(() => Object.keys(policy ?? {}).length > 0);
  const contentId = useId();
  return (
    <div className="flex flex-col gap-4">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="-ml-2 self-start text-muted-foreground"
        aria-expanded={open}
        aria-controls={open ? contentId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <ChevronDown
          aria-hidden
          className={cn(
            "-rotate-90 transition-transform motion-reduce:transition-none",
            open && "rotate-0",
          )}
        />
        <span>Retries by error type</span>
      </Button>
      {open && (
        <div id={contentId} className="grid grid-cols-2 gap-4 @lg:grid-cols-4">
          {ERROR_TYPES.map(([key, label]) => (
            <RetryField
              key={key}
              label={label}
              settingKey={key}
              value={policy?.[key]}
              placeholder={String(inherited)}
              disabled={disabled}
              onChange={(value) => onChange(key, value)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function isBelowInitial(settings: ModelPoolRetrySettings | null | undefined) {
  return (
    settings?.initialDelayMs !== undefined &&
    settings.maxDelayMs !== undefined &&
    settings.maxDelayMs < settings.initialDelayMs
  );
}
