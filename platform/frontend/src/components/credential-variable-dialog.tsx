"use client";

import { EnvironmentVariableSchema } from "@archestra/shared";
import { CircleCheck, Lock, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type {
  CredentialBindingOption,
  EnvVarDraft,
} from "@/components/environment-variable-dialog";
import { GitHubConnectButton } from "@/components/github-connect-button";
import { useCredentialsPageHref } from "@/components/kit/settings-link";
import Link from "@/components/link";
import { RuntimeCredentialIcon } from "@/components/runtime-credential-icon";
import { StandardFormDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { FieldDescription } from "@/components/ui/field-description";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  RadioGroup,
  RadioGroupItem,
  radioCardClass,
} from "@/components/ui/radio-group";
import { SecretInput } from "@/components/ui/secret-input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { DialogCancelButton } from "@/components/unsaved-changes-guard";
import { cn } from "@/lib/utils/tailwind";

/** Who provides a credential's value: one for everyone, or each person's own. */
type Provider = "static" | "installation";

export interface NewCredentialInput {
  name: string;
  scope: Provider;
  /** The organization's value, for a shared one. Empty: connect it later. */
  value: string;
}

/**
 * One dialog for a credential an Agent's container or an MCP server reads:
 * pick a saved credential, or make one and paste its value, and name the
 * variable it lands in. Nothing opens on top of it: making, connecting and
 * signing in happen in its own fields, and its one button saves all of it.
 */
export function CredentialVariableDialog({
  open,
  mode,
  initial,
  existingKeys,
  options,
  normalizeKey = (key) => key,
  requiredDescription,
  createCredential,
  connectCredential,
  connectGitHub,
  target = "agent",
  oneOffValue,
  perPersonDisabledReason,
  onClose,
  onConfirm,
}: {
  open: boolean;
  mode: "add" | "edit";
  initial: EnvVarDraft | null;
  existingKeys: string[];
  options: readonly CredentialBindingOption[];
  normalizeKey?: (key: string) => string;
  requiredDescription: string;
  /** Saves a reusable credential, and its value when given. */
  createCredential?: (
    input: NewCredentialInput,
  ) => Promise<CredentialBindingOption>;
  /** Saves the organization's value of a credential that has none yet. */
  connectCredential?: (id: string, value: string) => Promise<void>;
  /** Signs the caller in with GitHub for a credential; true once connected. */
  connectGitHub?: (id: string) => Promise<boolean>;
  /** What the variable is set on, for the dialog's wording. */
  target?: CredentialTarget;
  /**
   * A one-off secret's value is typed here (an MCP server keeps it), rather
   * than set after saving (an Agent's runtime). `storedKeys` names variables
   * that already have one; `validate` checks a new one.
   */
  oneOffValue?: {
    storedKeys?: ReadonlySet<string>;
    validate?: (value: string) => string | null;
  };
  /** Set when each person cannot provide their own, with why. */
  perPersonDisabledReason?: string;
  onClose: () => void;
  onConfirm: (draft: EnvVarDraft) => void;
}) {
  const credentialsHref = useCredentialsPageHref();
  const copy = COPY[target];
  const [source, setSource] = useState<string>(SOURCE_NONE);
  const [key, setKey] = useState("");
  const [keyEdited, setKeyEdited] = useState(false);
  const [name, setName] = useState("");
  const [provider, setProvider] = useState<Provider>("static");
  const [value, setValue] = useState("");
  const [required, setRequired] = useState(true);
  const [pending, setPending] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [signedIn, setSignedIn] = useState<string | null>(null);

  const initialOneOffValue =
    oneOffValue && initial && !initial.credentialId ? initial.value : "";
  // Reset only as it opens: the page behind it rebuilds `initial` and the
  // callbacks on every render, and a reset then would wipe what was typed.
  const wasOpen = useRef(false);
  useEffect(() => {
    const opening = open && !wasOpen.current;
    wasOpen.current = open;
    if (!opening) return;
    setSource(
      initial?.credentialId ??
        (initial
          ? SOURCE_ONE_OFF
          : createCredential
            ? SOURCE_NEW
            : SOURCE_NONE),
    );
    setKey(initial?.key ?? "");
    setKeyEdited(Boolean(initial?.key));
    setName("");
    setProvider(
      initial?.scope === "installation" && !perPersonDisabledReason
        ? "installation"
        : "static",
    );
    setValue(initialOneOffValue);
    setRequired(initial?.required ?? true);
    setPending(false);
    setSigningIn(false);
    setSignedIn(null);
  }, [
    open,
    initial,
    createCredential,
    perPersonDisabledReason,
    initialOneOffValue,
  ]);

  const saved = options.find((option) => option.id === source);
  const isNew = source === SOURCE_NEW;
  const isOneOff = source === SOURCE_ONE_OFF;
  // A saved organization credential with no value, that this reader may fill.
  const connectsSaved =
    !!saved &&
    saved.connected === false &&
    saved.canConnect === true &&
    !!connectCredential;
  const github = options.filter((option) => option.icon === "logo:github");
  const others = options.filter((option) => option.icon !== "logo:github");

  // The variable follows the credential until someone types their own.
  const suggestedKey = saved
    ? saved.defaultKey
    : isNew
      ? toEnvironmentKey(name)
      : "";
  const trimmedKey = normalizeKey(
    (keyEdited ? key : suggestedKey || key).trim(),
  );
  const duplicate = existingKeys.includes(trimmedKey) && trimmedKey !== "";
  const keyError = trimmedKey
    ? EnvironmentVariableSchema.shape.key.safeParse(trimmedKey).error?.issues[0]
        ?.message
    : undefined;
  const modelKey = target === "agent" && MODEL_ACCESS_KEYS.has(trimmedKey);
  // A one-off value typed here, for a host that keeps it.
  const typesOneOffValue = isOneOff && !!oneOffValue && provider === "static";
  const storedValue =
    typesOneOffValue && oneOffValue?.storedKeys?.has(trimmedKey) === true;
  const valueError =
    typesOneOffValue && value && oneOffValue?.validate
      ? oneOffValue.validate(value)
      : null;

  // A saved credential decides who provides it; otherwise the reader does.
  const scope: Provider = saved
    ? saved.allowedScopes.includes(provider)
      ? provider
      : (saved.allowedScopes[0] ?? "static")
    : provider;

  const canSubmit =
    source !== SOURCE_NONE &&
    trimmedKey !== "" &&
    !duplicate &&
    !keyError &&
    (!isNew || name.trim() !== "") &&
    !valueError &&
    !pending;

  async function submit() {
    if (!canSubmit) return;
    setPending(true);
    try {
      let credentialId = saved?.id;
      if (isNew && createCredential) {
        const created = await createCredential({
          name: name.trim(),
          scope: provider,
          value: provider === "static" ? value.trim() : "",
        });
        credentialId = created.id;
      } else if (connectsSaved && saved && value.trim()) {
        await connectCredential?.(saved.id, value.trim());
      }
      onConfirm({
        key: trimmedKey,
        type: "secret",
        scope,
        required: credentialId ? true : required,
        description: initial?.description ?? "",
        value: typesOneOffValue ? value : "",
        credentialId,
      });
    } catch {
      // The mutation already reported the error; keep what was typed.
    } finally {
      setPending(false);
    }
  }

  return (
    <StandardFormDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      size="small"
      className="sm:max-w-xl"
      isDirty={
        source !==
          (initial?.credentialId ?? (initial ? SOURCE_ONE_OFF : SOURCE_NEW)) ||
        name !== "" ||
        value !== initialOneOffValue ||
        (keyEdited && key !== (initial?.key ?? ""))
      }
      title={mode === "add" ? "Add credential" : "Edit credential"}
      description={copy.description}
      onSubmit={() => void submit()}
      footer={
        <>
          <DialogCancelButton>Cancel</DialogCancelButton>
          <Button type="submit" disabled={!canSubmit}>
            {pending ? "Saving…" : mode === "add" ? "Add credential" : "Save"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        <div className="flex flex-col gap-2">
          <Label htmlFor="credential-source">Credential</Label>
          <Select value={source} onValueChange={setSource}>
            <SelectTrigger id="credential-source" className="w-full">
              <SelectValue placeholder="Choose a credential" />
            </SelectTrigger>
            <SelectContent
              position="popper"
              className="w-[var(--radix-select-trigger-width)]"
            >
              {createCredential && (
                <>
                  <SelectItem
                    value={SOURCE_NEW}
                    icon={<Plus className="size-4" />}
                    description={
                      <span className="line-clamp-2 whitespace-normal">
                        Name it and paste its value here. {copy.reuse}
                      </span>
                    }
                  >
                    New credential
                  </SelectItem>
                  <SelectSeparator />
                </>
              )}
              {github.length > 0 && (
                <SelectGroup>
                  <SelectLabel>GitHub</SelectLabel>
                  {github.map((option) => (
                    <OptionItem
                      key={option.id}
                      option={option}
                      current={initial?.credentialId}
                    />
                  ))}
                </SelectGroup>
              )}
              {github.length === 0 && (
                <SelectGroup>
                  <SelectLabel>GitHub</SelectLabel>
                  <SelectItem
                    value={SOURCE_GITHUB_SETUP}
                    disabled
                    icon={<RuntimeCredentialIcon icon="logo:github" />}
                    description={
                      <span className="line-clamp-2 whitespace-normal">
                        Each person signs in with GitHub. Needs an organization
                        GitHub App, set up under Credentials.
                      </span>
                    }
                  >
                    GitHub sign-in
                  </SelectItem>
                </SelectGroup>
              )}
              {others.length > 0 && (
                <SelectGroup>
                  <SelectLabel>Saved credentials</SelectLabel>
                  {others.map((option) => (
                    <OptionItem
                      key={option.id}
                      option={option}
                      current={initial?.credentialId}
                    />
                  ))}
                </SelectGroup>
              )}
              <SelectSeparator />
              <SelectItem
                value={SOURCE_ONE_OFF}
                description={
                  <span className="line-clamp-2 whitespace-normal">
                    {oneOffValue ? copy.oneOffTyped : copy.oneOffDeferred}
                  </span>
                }
              >
                {copy.oneOffLabel}
              </SelectItem>
            </SelectContent>
          </Select>
          <FieldDescription>
            Saved credentials live on the{" "}
            <Link
              href={credentialsHref}
              className="font-medium text-foreground underline underline-offset-4"
            >
              Credentials
            </Link>{" "}
            page.
          </FieldDescription>
        </div>

        {isNew && (
          <div className="flex flex-col gap-4 rounded-lg border p-4">
            <div className="flex flex-col gap-2">
              <Label htmlFor="credential-name">Name</Label>
              <Input
                id="credential-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="GitHub token"
                autoFocus
              />
            </div>
            <ProviderChoice
              value={provider}
              onChange={setProvider}
              sharedHint={copy.sharedNew}
              perPersonHint={copy.perPersonHint}
              perPersonDisabledReason={perPersonDisabledReason}
            />
            {provider === "static" ? (
              <div className="flex flex-col gap-2">
                <Label htmlFor="credential-value">Value</Label>
                <SecretInput
                  id="credential-value"
                  value={value}
                  onChange={(event) => setValue(event.target.value)}
                  placeholder="Paste it now, or connect it later"
                  revealable
                  autoComplete="off"
                />
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                {copy.perPersonNew}
              </p>
            )}
          </div>
        )}

        {connectsSaved && (
          <div className="flex flex-col gap-2 rounded-lg border border-amber-500/40 p-4">
            <Label htmlFor="credential-value">
              {saved?.label} has no value yet
            </Label>
            <SecretInput
              id="credential-value"
              value={value}
              onChange={(event) => setValue(event.target.value)}
              placeholder="Paste it to connect, or leave it for later"
              revealable
              autoComplete="off"
            />
            <FieldDescription>{copy.connectHint}</FieldDescription>
          </div>
        )}

        {saved?.githubSignIn && (
          <GitHubSignIn
            copy={copy}
            connected={!!saved.personallyConnected || signedIn === saved.id}
            pending={signingIn}
            onConnect={
              connectGitHub
                ? async () => {
                    setSigningIn(true);
                    try {
                      if (await connectGitHub(saved.id)) setSignedIn(saved.id);
                    } finally {
                      setSigningIn(false);
                    }
                  }
                : undefined
            }
          />
        )}

        {isOneOff && (
          <ProviderChoice
            value={provider}
            onChange={setProvider}
            sharedHint={oneOffValue ? copy.sharedTyped : copy.sharedDeferred}
            perPersonHint={copy.perPersonHint}
            perPersonDisabledReason={perPersonDisabledReason}
          />
        )}

        {typesOneOffValue && (
          <div className="flex flex-col gap-2">
            <Label htmlFor="credential-value">Value</Label>
            <SecretInput
              id="credential-value"
              value={value}
              onChange={(event) => setValue(event.target.value)}
              placeholder={
                storedValue ? "Leave blank to keep the saved value" : ""
              }
              revealable
              autoComplete="off"
            />
            {valueError && (
              <p className="text-xs text-destructive">{valueError}</p>
            )}
          </div>
        )}

        <div className="flex flex-col gap-2">
          <Label htmlFor="credential-key">Environment variable</Label>
          <Input
            id="credential-key"
            value={keyEdited ? key : suggestedKey || key}
            onChange={(event) => {
              setKeyEdited(true);
              setKey(normalizeKey(event.target.value));
            }}
            placeholder="GITHUB_TOKEN"
            className="font-mono"
          />
          {duplicate && (
            <p className="text-xs text-destructive">
              A variable named &quot;{trimmedKey}&quot; already exists.
            </p>
          )}
          {keyError && <p className="text-xs text-destructive">{keyError}</p>}
          {modelKey && (
            <InlineNotice variant="info">
              <InlineNoticeText>
                Model access doesn&apos;t need a variable: choose it under
                &quot;Credentials to use&quot; on this page. A Claude Code
                subscription or company key reaches the run through the LLM
                proxy, never as a raw token.
              </InlineNoticeText>
            </InlineNotice>
          )}
        </div>

        {/* An MCP server checks only values asked for at installation. */}
        {isOneOff && (target === "agent" || provider === "installation") && (
          <div className="flex items-start justify-between gap-4 rounded-md border p-3">
            <div className="min-w-0 space-y-1">
              <Label htmlFor="credential-required">Required</Label>
              <div className="text-xs text-muted-foreground">
                {requiredDescription}
              </div>
            </div>
            <Switch
              id="credential-required"
              className="shrink-0"
              checked={required}
              onCheckedChange={setRequired}
            />
          </div>
        )}
      </div>
    </StandardFormDialog>
  );
}

function OptionItem({
  option,
  current,
}: {
  option: CredentialBindingOption;
  current?: string;
}) {
  // Keeping one already attached is fine; adding one the reader cannot use
  // is refused on save.
  const blocked = option.canAttach === false && option.id !== current;
  const perPerson = !option.allowedScopes.includes("static");
  return (
    <SelectItem
      value={option.id}
      disabled={blocked}
      icon={
        blocked ? (
          <Lock className="size-4" />
        ) : (
          <RuntimeCredentialIcon icon={option.icon ?? null} />
        )
      }
      description={
        <span className="line-clamp-2 whitespace-normal">
          {blocked ? (
            "You don't have access. Ask an admin to share it with you."
          ) : (
            <>
              {option.sourceLabel ??
                (perPerson ? "Each person's own" : "Organization")}
              {option.connected === false && (
                <span className="text-amber-700 dark:text-amber-400">
                  {" · no value yet"}
                </span>
              )}
              {option.description && ` · ${option.description}`}
            </>
          )}
        </span>
      }
    >
      {option.label}
    </SelectItem>
  );
}

/**
 * A per-person GitHub credential: everyone signs in for their own token on
 * their first run. The author can sign in here, in a popup, so they can try
 * the agent straight away without leaving the form.
 */
function GitHubSignIn({
  copy,
  connected,
  pending,
  onConnect,
}: {
  copy: (typeof COPY)[CredentialTarget];
  connected: boolean;
  pending: boolean;
  onConnect?: () => void;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-lg border p-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <div className="text-sm font-medium">Your GitHub account</div>
          <p className="text-xs text-muted-foreground">
            {connected
              ? "Connected. Runs you start push and open PRs as you."
              : `${copy.githubTry} Opens in a small window, so nothing here is lost.`}
          </p>
        </div>
        {connected ? (
          <span className="flex shrink-0 items-center gap-1.5 text-sm text-emerald-700 dark:text-emerald-400">
            <CircleCheck className="size-4" aria-hidden="true" />
            Connected
          </span>
        ) : (
          onConnect && (
            <GitHubConnectButton
              className="shrink-0"
              pending={pending}
              onClick={onConnect}
            />
          )
        )}
      </div>
      <p className="border-t pt-3 text-xs text-muted-foreground">
        {copy.githubOthers}
      </p>
    </div>
  );
}

function ProviderChoice({
  value,
  onChange,
  sharedHint,
  perPersonHint,
  perPersonDisabledReason,
}: {
  value: Provider;
  onChange: (value: Provider) => void;
  sharedHint?: string;
  perPersonHint: string;
  perPersonDisabledReason?: string;
}) {
  const choices: {
    value: Provider;
    label: string;
    hint: string;
    disabled?: boolean;
  }[] = [
    {
      value: "static",
      label: "One shared value",
      hint: sharedHint ?? "Every run uses the same value.",
    },
    {
      value: "installation",
      label: "Each person's own",
      hint: perPersonDisabledReason ?? perPersonHint,
      disabled: !!perPersonDisabledReason,
    },
  ];
  return (
    <div className="flex flex-col gap-2">
      <Label>Who provides the value</Label>
      <RadioGroup
        value={value}
        onValueChange={(next) => onChange(next as Provider)}
        className="grid gap-2 sm:grid-cols-2"
      >
        {choices.map((choice) => (
          <Label
            key={choice.value}
            htmlFor={`credential-provider-${choice.value}`}
            className={cn(
              "flex cursor-pointer items-start gap-2 rounded-md p-3 font-normal",
              radioCardClass(),
            )}
          >
            <RadioGroupItem
              id={`credential-provider-${choice.value}`}
              value={choice.value}
              disabled={choice.disabled}
              className="mt-0.5"
            />
            <span className="flex flex-col gap-0.5">
              <span className="text-sm font-medium">{choice.label}</span>
              <span className="text-xs text-muted-foreground">
                {choice.hint}
              </span>
            </span>
          </Label>
        ))}
      </RadioGroup>
    </div>
  );
}

/** "GitHub token" → GITHUB_TOKEN. */
function toEnvironmentKey(name: string): string {
  return name
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/** Where a credential variable is set: an Agent's runtime or an MCP server. */
export type CredentialTarget = "agent" | "server";

const COPY = {
  agent: {
    description:
      "A token or key the agent's container logs in with. Hidden after saving and never shown to the model.",
    reuse: "Reusable across agents.",
    oneOffLabel: "Value for this agent only",
    oneOffDeferred: "Not reusable. Its value is set after saving the agent.",
    oneOffTyped: "Not reusable. Kept with this agent.",
    sharedDeferred: "Set after saving the agent.",
    sharedTyped: "Every run uses the same value.",
    sharedNew: "Every run uses the same value.",
    perPersonHint: "Asked for on each person's first run.",
    perPersonNew:
      "Each person is asked for theirs on their first run, and it is reused across their agents.",
    connectHint:
      "Saved as the organization's value, used by every agent with this credential.",
    githubTry: "Sign in now to try the agent right away.",
    githubOthers:
      "Everyone else who uses this agent signs in with their own account on their first run.",
  },
  server: {
    description:
      "A token or key the MCP server reads. Hidden after saving and never shown to the model.",
    reuse: "Reusable across servers and agents.",
    oneOffLabel: "Value for this server only",
    oneOffDeferred: "Not reusable. Its value is set after saving the server.",
    oneOffTyped: "Not reusable. Kept with this server.",
    sharedDeferred: "Set after saving the server.",
    sharedTyped: "Every installation uses the same value.",
    sharedNew: "Every installation uses the same value.",
    perPersonHint: "Asked for when each person installs it.",
    perPersonNew:
      "Each person is asked for theirs when they install it, and it is reused wherever they need it.",
    connectHint:
      "Saved as the organization's value, used everywhere this credential is.",
    githubTry: "Sign in now to try it right away.",
    githubOthers:
      "Everyone else signs in with their own account when they install it.",
  },
} as const;

const SOURCE_NONE = "";
const SOURCE_NEW = "__new__";
const SOURCE_ONE_OFF = "__one-off__";
const SOURCE_GITHUB_SETUP = "__github-setup__";

/**
 * Model keys a run already gets from its "Credentials to use" choice, through
 * the LLM proxy. Declaring them as variables would put a raw key in the
 * container, and CLAUDE_CODE_OAUTH_TOKEN is filled from a person's Claude
 * subscription by the platform.
 */
const MODEL_ACCESS_KEYS = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
]);
