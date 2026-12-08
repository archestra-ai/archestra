"use client";

import { Check, Plus } from "lucide-react";
import { type ReactNode, useId } from "react";
import { TerminalBlock } from "@/app/connection/terminal-block";
import { SettingsLink } from "@/components/settings-link";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  RadioGroup,
  RadioGroupItem,
  radioCardClass,
} from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils/tailwind";

/**
 * The numbered "how to connect" rail shared by the LLM Proxy page and the MCP
 * Gateway's Connect tab: endpoint, then how callers authenticate, then that
 * method's credential.
 */

export type ConnectStepProps = {
  title: string;
  done?: boolean;
  /** A secondary action at the end of the title line, e.g. "+ Create new". */
  titleAction?: React.ReactNode;
  /** A short line under the title, beside `actions`. */
  detail?: React.ReactNode;
  /** The step's control, at the end of the detail line. */
  actions?: React.ReactNode;
  /** Content under the step, e.g. a key field or a request. */
  children?: React.ReactNode;
};

/**
 * One step of a numbered rail: a marker with a line down to the next step.
 *
 * - `"rail"` (default) is the connect rail of the LLM Proxy, model pools and
 *   the MCP Gateway's Connect tab: an outlined 28px marker that ticks when
 *   the step is `done`. Render these inside an `<ol>`; the list draws the
 *   line and drops it after the last item.
 * - `"wizard"` is the wizard rail of the Connect page and the plugin install
 *   dialog: a filled 32px marker and a larger title. Steps stack directly
 *   under each other so the rail reads as one line; pass `last` on the final
 *   one to end it.
 */
export function ConnectStep({
  variant = "rail",
  number,
  title,
  done,
  titleAction,
  detail,
  actions,
  last = false,
  children,
}: ConnectStepProps & {
  number: number;
  variant?: "rail" | "wizard";
  /** `"wizard"` only: no connector line below the marker. */
  last?: boolean;
}) {
  if (variant === "wizard") {
    return (
      <div className="grid grid-cols-[32px_minmax(0,1fr)] gap-x-4">
        <div className="flex flex-col items-center">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary font-mono text-[13px] font-bold text-primary-foreground">
            {number}
          </div>
          {!last && <div className="w-px flex-1 bg-border" />}
        </div>
        <div className={cn("min-w-0", !last && "pb-8")}>
          <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
            <h3 className="text-[17px] font-bold tracking-tight text-foreground">
              {title}
            </h3>
            {titleAction}
          </div>
          <div className="mt-3">{children}</div>
        </div>
      </div>
    );
  }

  return (
    <li className="relative flex gap-3.5 pb-10 before:absolute before:top-8 before:bottom-1 before:left-3.5 before:w-px before:bg-border last:pb-0 last:before:hidden">
      <span className="flex size-7 shrink-0 items-center justify-center rounded-full border border-muted-foreground/40 bg-background text-xs font-semibold text-muted-foreground tabular-nums">
        {number}
      </span>
      <section className="min-w-0 flex-1 space-y-3">
        <div className="flex min-h-7 items-center justify-between gap-3">
          <h2 className="flex items-center gap-1.5 text-base leading-7 font-semibold">
            {title}
            {done && (
              <Check
                className="size-4 text-green-600 dark:text-green-500"
                aria-label="Done"
              />
            )}
          </h2>
          {titleAction}
        </div>
        {(detail || actions) && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            {detail && (
              <div className="min-w-0 flex-[1_1_16rem] text-sm text-muted-foreground">
                {detail}
              </div>
            )}
            {actions && (
              <div className="flex flex-wrap items-center gap-2">{actions}</div>
            )}
          </div>
        )}
        {children}
      </section>
    </li>
  );
}

export type AuthMethodOption<T extends string> = {
  value: T;
  title: string;
  description: string;
  /** Where the credentials of this kind are managed; omitted when nowhere. */
  manage?: { label: string; href: string };
};

/** The one control that picks how callers authenticate, as radio cards. */
export function AuthMethodPicker<T extends string>({
  methods,
  value,
  onChange,
  unavailable,
}: {
  methods: AuthMethodOption<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Methods that can't be picked right now, with the reason shown on hover. */
  unavailable?: Partial<Record<T, string>>;
}) {
  const id = useId();
  return (
    <RadioGroup
      aria-label="Authentication method"
      value={value}
      onValueChange={(next) => onChange(next as T)}
      className="grid gap-3 md:grid-cols-2"
    >
      {methods.map((method) => {
        const checked = value === method.value;
        const reason = unavailable?.[method.value];
        const card = (
          <div
            key={method.value}
            className={cn(
              "flex flex-col rounded-md",
              radioCardClass({ checked, disabled: !!reason }),
            )}
          >
            {/* The label carries the card's padding and grows to fill it, so
                anywhere on the card selects the method except the manage link,
                which sits beside the label (not inside it) and is only as wide
                as its text. */}
            <Label
              htmlFor={`${id}-${method.value}`}
              className={cn(
                "flex flex-1 items-start gap-3 p-3 font-normal",
                reason ? "cursor-not-allowed" : "cursor-pointer",
              )}
            >
              <RadioGroupItem
                id={`${id}-${method.value}`}
                value={method.value}
                disabled={!!reason}
                className="mt-0.5"
              />
              <span className="space-y-1">
                <span className="block text-sm font-medium">
                  {method.title}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {method.description}
                </span>
              </span>
            </Label>
            {method.manage && (
              // Every manage page is in Settings; a reader who cannot see
              // Settings gets no link rather than a bounce.
              <SettingsLink
                href={method.manage.href}
                // Text-wide, 24px tall (WCAG 2.5.8), aligned under the title.
                className="-mt-2 mb-2 ml-10 self-start py-1 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                fallback={null}
              >
                {method.manage.label} →
              </SettingsLink>
            )}
          </div>
        );
        if (!reason) return card;
        return (
          <Tooltip key={method.value}>
            <TooltipTrigger asChild>{card}</TooltipTrigger>
            <TooltipContent className="max-w-64">{reason}</TooltipContent>
          </Tooltip>
        );
      })}
    </RadioGroup>
  );
}

/**
 * The credential control: a picker of the existing ones, or — when there are
 * none yet — creating one as the primary action. With choices, creating
 * another lives on the step's title line ({@link CreateNewLink}).
 */
export function CredentialSelect({
  label,
  createLabel,
  canCreate,
  onCreate,
  options,
  value,
  onChange,
  noneLabel,
}: {
  label: string;
  createLabel: string;
  canCreate: boolean;
  onCreate: () => void;
  /**
   * In display order. Options with a `group` are listed under that heading;
   * the headings appear only when the options fall into more than one group.
   */
  options: Array<{
    id: string;
    label: string;
    group?: string;
    /** A second line in the open list only, such as what the option reaches. */
    description?: string;
  }>;
  value: string | undefined;
  onChange: (id: string | null) => void;
  /** Offered when picking nothing is valid. */
  noneLabel?: string;
}) {
  const groups: Array<{ heading: string | undefined; items: typeof options }> =
    [];
  for (const option of options) {
    const last = groups.at(-1);
    if (last && last.heading === option.group) last.items.push(option);
    else groups.push({ heading: option.group, items: [option] });
  }
  const showHeadings = groups.length > 1;
  if (options.length === 0) {
    return canCreate ? (
      <Button onClick={onCreate}>
        <Plus />
        {createLabel}
      </Button>
    ) : null;
  }
  return (
    <Select
      value={value ?? (noneLabel ? NONE_VALUE : "")}
      onValueChange={(next) => onChange(next === NONE_VALUE ? null : next)}
    >
      <SelectTrigger aria-label={label} className="w-64">
        <SelectValue placeholder={`Choose a ${label.toLowerCase()}`} />
      </SelectTrigger>
      <SelectContent>
        {noneLabel && <SelectItem value={NONE_VALUE}>{noneLabel}</SelectItem>}
        {groups.map((group, index) => (
          <SelectGroup key={group.heading ?? `group-${index}`}>
            {showHeadings && group.heading && (
              <SelectLabel>{group.heading}</SelectLabel>
            )}
            {group.items.map((option) => (
              <SelectItem
                key={option.id}
                value={option.id}
                description={option.description}
              >
                {option.label}
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * The secondary "+ Create new" on a step's title line, beside a picker that
 * already has choices. It opens the create dialog, which hands the new
 * credential back already selected.
 */
export function CreateNewLink({
  label,
  onCreate,
}: {
  label: string;
  onCreate: () => void;
}) {
  return (
    <Button
      variant="link"
      size="sm"
      className="h-7 px-0"
      aria-label={label}
      onClick={onCreate}
    >
      <Plus />
      Create new
    </Button>
  );
}

/**
 * How an OAuth client gets the access token a request sends: a token request
 * for an application, or the sign-in flow for user tokens.
 */
export function OauthTokenRequest({
  clientId,
  grantType,
  scope,
  renderCode = (code) => <TerminalBlock code={code} />,
  textClassName = "text-sm",
}: {
  clientId: string;
  grantType: "client_credentials" | "authorization_code";
  scope: string;
  renderCode?: (code: string) => ReactNode;
  /** The type size of the explanation, for a caller whose own text is smaller. */
  textClassName?: string;
}) {
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  if (grantType === "authorization_code") {
    return (
      <p className={cn(textClassName, "text-muted-foreground")}>
        Your app signs the user in at{" "}
        <code className="font-mono text-xs">
          {origin}/api/auth/oauth2/authorize
        </code>{" "}
        (PKCE, scope <code className="font-mono text-xs">{scope}</code>), then
        exchanges the code for an access token at{" "}
        <code className="font-mono text-xs">
          {origin}/api/auth/oauth2/token
        </code>
        .
      </p>
    );
  }
  return (
    <div className="space-y-2">
      <p className={cn(textClassName, "text-muted-foreground")}>
        Get an access token with the client's secret.{" "}
        <code className="font-mono text-xs">$CLIENT_SECRET</code> was shown once
        when the client was created. If you no longer have it, rotate it in{" "}
        <SettingsLink
          href="/settings/oauth-clients"
          className="underline underline-offset-2 hover:text-foreground"
        >
          OAuth clients
        </SettingsLink>
        .
      </p>
      {renderCode(
        [
          `curl -X POST "${origin}/api/auth/oauth2/token" \\`,
          `  -d "grant_type=client_credentials" \\`,
          `  -d "client_id=${clientId}" \\`,
          `  -d "client_secret=$CLIENT_SECRET" \\`,
          `  -d "scope=${scope}"`,
        ].join("\n"),
      )}
    </div>
  );
}

const NONE_VALUE = "__none__";
