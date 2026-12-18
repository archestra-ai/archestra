"use client";

import { Eye, EyeOff, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import Link from "@/components/link";
import { SecretCopyButton } from "@/components/secret-copy-button";
import {
  TerminalCard,
  terminalActionClass,
  terminalCodeClass,
} from "@/components/terminal-surface";
import { ServiceAccountHint } from "@/components/tokens/service-account-hint";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { useFetchUserTokenValue, useUserToken } from "@/lib/user-token.query";
import { cn } from "@/lib/utils/tailwind";

const PERSONAL_TOKEN_ID = "__personal__";

export type SelectedGatewayToken = {
  /** Changes when another token is picked. */
  id: string;
  tokenStart: string;
  resolve: () => Promise<string | null>;
};

/**
 * Auth-header row for the generic "Any Client" flow. Shows the caller's
 * personal token masked and reveals or copies the real value on demand.
 * Automation is pointed at service account keys instead.
 */
export function GenericAuthRow({
  placeholder,
  bare = false,
  onTokenChange,
}: {
  placeholder: string;
  /** When true, render just the raw token (no `Bearer ` prefix). Used by clients
   *  whose credential UI prepends the scheme automatically (e.g. n8n Bearer Auth). */
  bare?: boolean;
  /**
   * Told about the personal token, so an example elsewhere can use it: its
   * masked form and how to read its value; null while there is none.
   */
  onTokenChange?: (token: SelectedGatewayToken | null) => void;
}) {
  const { data: userToken } = useUserToken();
  const [exposedValue, setExposedValue] = useState<string | null>(null);
  const [isCopying, setIsCopying] = useState(false);
  const fetchUserTokenMutation = useFetchUserTokenValue();
  const isLoading = fetchUserTokenMutation.isPending;

  const previewValue = exposedValue
    ? exposedValue
    : userToken
      ? `${userToken.tokenStart}***`
      : placeholder;

  const fetchTokenValue = async (): Promise<string | null> => {
    const res = await fetchUserTokenMutation.mutateAsync();
    return res?.value ?? null;
  };

  const handleToggleExpose = async () => {
    if (exposedValue) {
      setExposedValue(null);
      return;
    }
    const value = await fetchTokenValue();
    if (value) setExposedValue(value);
  };

  const headerValue = bare ? previewValue : `Bearer ${previewValue}`;
  const tokenStart = userToken?.tokenStart;
  const fetchTokenValueRef = useRef(fetchTokenValue);
  fetchTokenValueRef.current = fetchTokenValue;
  useEffect(() => {
    onTokenChange?.(
      tokenStart
        ? {
            id: PERSONAL_TOKEN_ID,
            tokenStart,
            resolve: () => fetchTokenValueRef.current(),
          }
        : null,
    );
  }, [onTokenChange, tokenStart]);
  // The on-screen value is masked, so putting the real token on the clipboard
  // is an explicit menu choice (SecretCopyButton).
  const getSecretText = async (): Promise<string | null> => {
    const value = exposedValue ?? (await fetchTokenValue());
    if (!value) return null; // fetch failed; the mutation already surfaced a toast
    return bare ? value : `Bearer ${value}`;
  };

  if (!userToken) {
    return (
      <div className="space-y-2">
        <div className="text-xs text-muted-foreground">
          No token yet — provision one from{" "}
          <Link
            href="/account?highlight=personal-token"
            className="underline hover:text-foreground"
          >
            Personal Settings
          </Link>
          .
        </div>
        <ServiceAccountHint />
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <TerminalCard className="relative">
        <div className="absolute right-2 top-2 flex items-center gap-1">
          <UnstyledButton
            type="button"
            onClick={handleToggleExpose}
            disabled={isLoading}
            aria-label={exposedValue ? "Hide token" : "Reveal token"}
            className={cn(terminalActionClass, "size-7")}
          >
            {isLoading && !isCopying ? (
              <Loader2 className="size-3.5 animate-spin" strokeWidth={2} />
            ) : exposedValue ? (
              <EyeOff className="size-3.5" strokeWidth={2} />
            ) : (
              <Eye className="size-3.5" strokeWidth={2} />
            )}
          </UnstyledButton>
          <SecretCopyButton
            variant="terminal"
            getSecretText={getSecretText}
            placeholderText={bare ? placeholder : `Bearer ${placeholder}`}
            disabled={isLoading}
            onBusyChange={setIsCopying}
          />
        </div>
        <pre
          className={cn("m-0 overflow-auto px-5 py-4 pr-24", terminalCodeClass)}
        >
          {headerValue}
        </pre>
      </TerminalCard>
      <ServiceAccountHint />
    </div>
  );
}
