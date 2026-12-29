"use client";

import {
  ChevronDown,
  ClipboardPaste,
  KeyRound,
  MoreHorizontal,
  Plus,
  SlidersHorizontal,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import {
  CredentialVariableDialog,
  type NewCredentialInput,
} from "@/components/credential-variable-dialog";
import { EmptyState } from "@/components/empty-state";
import { EnvPasteDialog } from "@/components/env-paste-dialog";
import {
  type CredentialBindingOption,
  EnvironmentVariableDialog,
  type EnvVarDraft,
  type EnvVarType,
} from "@/components/environment-variable-dialog";
import { RuntimeCredentialIcon } from "@/components/runtime-credential-icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils/tailwind";

interface DeploymentEnvironmentVariablesEditorProps {
  hideHeading?: boolean;
  value: EnvVarDraft[];
  onChange: (value: EnvVarDraft[]) => void;
  description: ReactNode;
  targetLabel: string;
  installationLabel: string;
  staticLabel: string;
  installationDescription?: string;
  staticDescription?: string;
  requiredDescription: string;
  promptedValueLabel: string;
  deferStaticSecretValue?: boolean;
  installationOnlyForSecrets?: boolean;
  allowRequiredStaticSecret?: boolean;
  normalizeKey?: (key: string) => string;
  credentialBindingOptions?: readonly CredentialBindingOption[];
  /** Saves a new reusable credential from the credential dialog. */
  createCredential?: (
    input: NewCredentialInput,
  ) => Promise<CredentialBindingOption>;
  /** Saves the organization's value of a credential that has none yet. */
  connectCredential?: (id: string, value: string) => Promise<void>;
  /** Signs the caller in with GitHub for a credential. */
  connectGitHub?: (id: string) => Promise<boolean>;
}

/**
 * A container runtime's environment: the credentials it logs in with, then
 * the plain settings it reads. Secrets and settings are different things to
 * the reader — one is "can it push to the repo", the other is configuration
 * — so they are listed apart.
 */
export function DeploymentEnvironmentVariablesEditor({
  hideHeading = false,
  value,
  onChange,
  description,
  targetLabel,
  installationLabel,
  staticLabel,
  installationDescription,
  staticDescription,
  requiredDescription,
  promptedValueLabel,
  deferStaticSecretValue = false,
  installationOnlyForSecrets = false,
  allowRequiredStaticSecret = false,
  normalizeKey,
  credentialBindingOptions,
  createCredential,
  connectCredential,
  connectGitHub,
}: DeploymentEnvironmentVariablesEditorProps) {
  const [dialog, setDialog] = useState<
    { mode: "add"; type: EnvVarType } | { mode: "edit"; index: number } | null
  >(null);
  // Credentials come first: they are why most people open this section.
  const offersCredentials = credentialBindingOptions !== undefined;
  const addCredential = () => setDialog({ mode: "add", type: "secret" });
  // Credentials open their own dialog; plain settings the generic one.
  const editsCredential =
    offersCredentials &&
    dialog !== null &&
    (dialog.mode === "add"
      ? dialog.type === "secret"
      : value[dialog.index]?.type === "secret");
  const otherKeys = value
    .filter((_, index) =>
      dialog?.mode === "edit" ? index !== dialog.index : true,
    )
    .map((entry) => entry.key);
  const confirm = (draft: EnvVarDraft) => {
    if (dialog?.mode === "edit") {
      onChange(
        value.map((entry, index) => (index === dialog.index ? draft : entry)),
      );
    } else {
      onChange([...value, draft]);
    }
    setDialog(null);
  };
  const addSetting = () => setDialog({ mode: "add", type: "plain_text" });
  // `paste` adds lines; `settings` rewrites the plain settings as one .env.
  const [envText, setEnvText] = useState<"paste" | "settings" | null>(null);
  const options = credentialBindingOptions ?? [];
  const optionFor = (entry: EnvVarDraft) =>
    options.find((option) => option.id === entry.credentialId);
  const entries = value.map((entry, index) => ({ entry, index }));
  const credentials = entries.filter(({ entry }) => entry.type === "secret");
  const settings = entries.filter(({ entry }) => entry.type !== "secret");
  const remove = (index: number) =>
    onChange(value.filter((_, i) => i !== index));
  const awaitingValue = credentials.filter(
    ({ entry }) =>
      entry.required && entry.scope === "static" && !entry.credentialId,
  ).length;
  const summary = [
    countLabel(credentials.length, "credential"),
    countLabel(settings.length, "setting"),
    ...(awaitingValue
      ? [
          `${awaitingValue} ${awaitingValue === 1 ? "needs a value" : "need values"} after saving`,
        ]
      : []),
  ].join(" · ");

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          {!hideHeading && (
            <h3 className="text-[15px] font-semibold">
              Credentials and environment
            </h3>
          )}
          {value.length > 0 ? (
            <p className="text-[13px] text-muted-foreground">{summary}</p>
          ) : (
            description && (
              <p className="text-[13px] leading-normal text-muted-foreground">
                {description}
              </p>
            )
          )}
        </div>
        {value.length > 0 && (
          <AddEnvironmentEntryMenu
            onCredential={offersCredentials ? addCredential : undefined}
            onSetting={addSetting}
            onPaste={() => setEnvText("paste")}
          />
        )}
      </div>

      {value.length === 0 ? (
        <EmptyState
          variant="inline"
          title="No credentials or settings yet."
          action={
            <AddEnvironmentEntryButtons
              onCredential={offersCredentials ? addCredential : undefined}
              onSetting={addSetting}
              onPaste={() => setEnvText("paste")}
            />
          }
        />
      ) : (
        <>
          {credentials.length > 0 && (
            <section aria-label="Credentials" className="space-y-1">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h4 className="text-[13px] font-semibold">Credentials</h4>
                <span className="text-xs text-muted-foreground">
                  Secret · hidden after saving · never shown to the model
                </span>
              </div>
              <ul className="divide-y">
                {credentials.map(({ entry, index }) => (
                  <li
                    key={`${entry.key}-${index}`}
                    className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 py-3 text-[13px] sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
                  >
                    <span className="min-w-0">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="min-w-0 max-w-full break-all font-mono font-medium">
                          {entry.key}
                        </span>
                        {!entry.required && (
                          <Badge
                            size="xs"
                            variant="secondary"
                            className="font-normal"
                          >
                            Optional
                          </Badge>
                        )}
                      </span>
                      {entry.description && (
                        <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                          {entry.description}
                        </span>
                      )}
                    </span>
                    <CredentialSource
                      entry={entry}
                      option={optionFor(entry)}
                      installationLabel={installationLabel}
                      onPick={() => setDialog({ mode: "edit", index })}
                      // Connecting reopens this credential's dialog, which
                      // asks for the missing value in place.
                      onConnect={
                        connectCredential && optionFor(entry)?.canConnect
                          ? () => setDialog({ mode: "edit", index })
                          : undefined
                      }
                    />
                    <RowActions
                      label={entry.key}
                      onEdit={() => setDialog({ mode: "edit", index })}
                      onRemove={() => remove(index)}
                    />
                  </li>
                ))}
              </ul>
            </section>
          )}
          {settings.length > 0 && (
            <section aria-label="Settings" className="space-y-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h4 className="text-[13px] font-semibold">
                  Settings{" "}
                  <span className="font-normal text-muted-foreground">
                    · {countLabel(settings.length, "plain value")}
                  </span>
                </h4>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setEnvText("settings")}
                >
                  Edit as .env
                </Button>
              </div>
              <ul className="divide-y rounded-lg border bg-muted/40 px-2.5">
                {settings.map(({ entry, index }) => (
                  <li
                    key={`${entry.key}-${index}`}
                    className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-2.5 text-xs sm:grid-cols-[minmax(0,1.4fr)_minmax(0,2fr)_auto]"
                  >
                    <span className="min-w-0 truncate font-mono">
                      {entry.key}
                    </span>
                    <span className="col-start-1 min-w-0 truncate font-mono text-muted-foreground sm:col-start-auto">
                      {settingValueLabel(entry, promptedValueLabel)}
                    </span>
                    <RowActions
                      label={entry.key}
                      onEdit={() => setDialog({ mode: "edit", index })}
                      onRemove={() => remove(index)}
                    />
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}

      {offersCredentials && (
        <CredentialVariableDialog
          open={editsCredential}
          mode={dialog?.mode === "edit" ? "edit" : "add"}
          initial={dialog?.mode === "edit" ? value[dialog.index] : null}
          existingKeys={otherKeys}
          options={options}
          normalizeKey={normalizeKey}
          requiredDescription={requiredDescription}
          createCredential={createCredential}
          connectCredential={connectCredential}
          connectGitHub={connectGitHub}
          onClose={() => setDialog(null)}
          onConfirm={confirm}
        />
      )}
      <EnvironmentVariableDialog
        open={dialog !== null && !editsCredential}
        mode={dialog?.mode === "edit" ? "edit" : "add"}
        initial={dialog?.mode === "edit" ? value[dialog.index] : null}
        existingKeys={otherKeys}
        targetLabel={targetLabel}
        installationLabel={installationLabel}
        staticLabel={staticLabel}
        installationDescription={installationDescription}
        staticDescription={staticDescription}
        requiredDescription={requiredDescription}
        deferStaticSecretValue={deferStaticSecretValue}
        installationOnlyForSecrets={installationOnlyForSecrets}
        allowRequiredStaticSecret={allowRequiredStaticSecret}
        normalizeKey={normalizeKey}
        credentialBindingOptions={credentialBindingOptions}
        onClose={() => setDialog(null)}
        onConfirm={confirm}
      />
      <EnvPasteDialog
        open={envText !== null}
        mode={envText === "settings" ? "edit" : "add"}
        initialText={
          envText === "settings"
            ? settings
                .filter(({ entry }) => entry.scope === "static")
                .map(({ entry }) => `${entry.key}=${entry.value}`)
                .join("\n")
            : ""
        }
        existingKeys={(envText === "settings"
          ? value.filter(
              (entry) => entry.type === "secret" || entry.scope !== "static",
            )
          : value
        ).map((entry) => entry.key)}
        normalizeKey={normalizeKey}
        onClose={() => setEnvText(null)}
        onConfirm={(drafts) => {
          onChange(
            envText === "settings"
              ? [
                  ...value.filter(
                    (entry) =>
                      entry.type === "secret" || entry.scope !== "static",
                  ),
                  ...drafts,
                ]
              : [...value, ...drafts],
          );
          setEnvText(null);
        }}
      />
    </div>
  );
}

function CredentialSource({
  entry,
  option,
  installationLabel,
  onPick,
  onConnect,
}: {
  entry: EnvVarDraft;
  option: CredentialBindingOption | undefined;
  installationLabel: string;
  onPick: () => void;
  onConnect?: () => void;
}) {
  const perPerson = entry.scope === "installation";
  // An organization credential with no value fails every run: say so here,
  // and connect it here, rather than send the reader to Settings.
  const missingValue = !perPerson && option?.connected === false;
  const github = option?.icon === "logo:github";
  return (
    <span className="col-start-1 flex min-w-0 items-center gap-2.5 sm:col-start-auto">
      <span
        aria-hidden="true"
        className={cn(
          "flex size-[22px] shrink-0 items-center justify-center rounded-md [&_svg]:size-3.5",
          github
            ? "bg-[#24292F] text-white"
            : option
              ? "bg-primary text-primary-foreground"
              : "bg-muted text-muted-foreground",
        )}
      >
        {option ? (
          <RuntimeCredentialIcon icon={option.icon ?? null} />
        ) : (
          <span className="text-[10px]">—</span>
        )}
      </span>
      <span className="min-w-0">
        <span className="block truncate">
          {option
            ? (option.sourceLabel ?? option.label)
            : perPerson
              ? `${installationLabel} value`
              : "Value for this agent"}
        </span>
        {missingValue ? (
          <span className="flex items-center gap-1.5 text-xs text-amber-700 dark:text-amber-400">
            <span className="truncate">Not connected yet</span>
            {onConnect && (
              <Button
                type="button"
                size="xs"
                variant="link"
                className="h-auto px-0 text-xs"
                onClick={onConnect}
              >
                Connect
              </Button>
            )}
          </span>
        ) : option || perPerson ? (
          <span
            className={cn(
              "block truncate text-xs",
              perPerson
                ? "text-amber-700 dark:text-amber-400"
                : "text-green-700 dark:text-green-400",
            )}
          >
            {perPerson
              ? "Each person connects on first run"
              : "Organization credential · connected"}
          </span>
        ) : (
          <Button
            type="button"
            size="xs"
            variant="link"
            className="h-auto px-0 text-xs"
            onClick={onPick}
          >
            Pick a credential
          </Button>
        )}
      </span>
    </span>
  );
}

function RowActions({
  label,
  onEdit,
  onRemove,
}: {
  label: string;
  onEdit: () => void;
  onRemove: () => void;
}) {
  return (
    <span className="col-start-2 row-span-2 row-start-1 self-start sm:col-start-3 sm:row-span-1 sm:row-start-auto sm:self-center">
      <span className="sm:hidden">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={`Actions for ${label}`}
            >
              <MoreHorizontal className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={onEdit}>Edit</DropdownMenuItem>
            <DropdownMenuItem onSelect={onRemove}>Remove</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
      <span className="hidden justify-end gap-0.5 sm:flex">
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label={`Edit ${label}`}
          onClick={onEdit}
        >
          Edit
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label={`Remove ${label}`}
          onClick={onRemove}
        >
          Remove
        </Button>
      </span>
    </span>
  );
}

function settingValueLabel(entry: EnvVarDraft, promptedValueLabel: string) {
  if (entry.scope === "installation") return `Provided ${promptedValueLabel}`;
  if (!entry.value) return "—";
  // A long encoded blob says nothing useful as text; its size does.
  if (entry.value.length > 120 && /^[A-Za-z0-9+/=]+$/.test(entry.value)) {
    return `${entry.value.slice(0, 32)}… · ${(entry.value.length / 1024).toFixed(1)} KB, base64`;
  }
  return entry.value;
}

function countLabel(count: number, noun: string) {
  return `${count} ${count === 1 ? noun : `${noun}s`}`;
}

/**
 * How a credential or a setting is added to an environment, the same for an
 * Agent's runtime and an MCP server: a menu once there are entries.
 */
export function AddEnvironmentEntryMenu({
  onCredential,
  onSetting,
  onPaste,
}: AddEnvironmentEntryProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" size="sm" variant="outline">
          <Plus className="size-4" />
          <span>Add</span>
          <ChevronDown className="size-3.5 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        {onCredential && (
          <DropdownMenuItem onSelect={onCredential}>
            <KeyRound className="size-4" />
            <span className="flex flex-col">
              <span>Credential</span>
              <span className="text-xs text-muted-foreground">
                A token or key, e.g. GITHUB_TOKEN
              </span>
            </span>
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={onSetting}>
          <SlidersHorizontal className="size-4" />
          <span className="flex flex-col">
            <span>Setting</span>
            <span className="text-xs text-muted-foreground">
              A plain value, e.g. LOG_LEVEL
            </span>
          </span>
        </DropdownMenuItem>
        {onPaste && (
          <DropdownMenuItem onSelect={onPaste}>
            <ClipboardPaste className="size-4" />
            <span>Paste .env</span>
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** {@link AddEnvironmentEntryMenu}'s buttons, for an empty environment. */
export function AddEnvironmentEntryButtons({
  onCredential,
  onSetting,
  onPaste,
}: AddEnvironmentEntryProps) {
  return (
    <div className="flex flex-wrap gap-2">
      {onCredential && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={onCredential}
        >
          <KeyRound className="size-4" />
          <span>Add credential</span>
        </Button>
      )}
      <Button
        type="button"
        size="sm"
        variant={onCredential ? "ghost" : "outline"}
        onClick={onSetting}
      >
        <Plus className="size-4" />
        <span>{onCredential ? "Add setting" : "Add variable"}</span>
      </Button>
      {onPaste && (
        <Button type="button" size="sm" variant="ghost" onClick={onPaste}>
          Paste .env
        </Button>
      )}
    </div>
  );
}

interface AddEnvironmentEntryProps {
  /** Absent where credentials cannot be bound. */
  onCredential?: () => void;
  onSetting: () => void;
  onPaste?: () => void;
}
