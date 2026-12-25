"use client";

import { AlertTriangle, CircleSlash } from "lucide-react";
import { useId } from "react";
import { ServiceAccountSelect } from "@/components/service-account-select";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Label } from "@/components/ui/label";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useServiceAccounts } from "@/lib/service-account.query";

type OAuthServiceAccountFieldProps = {
  clientType: "mcp" | "llm";
  value: string | null;
  onChange: (id: string | null) => void;
};

export function OAuthServiceAccountField(props: OAuthServiceAccountFieldProps) {
  const { data: canReadAccounts } = useHasPermissions({
    serviceAccount: ["read"],
  });
  return canReadAccounts ? <ReadableServiceAccountField {...props} /> : null;
}

function ReadableServiceAccountField({
  value,
  onChange,
  clientType,
}: OAuthServiceAccountFieldProps) {
  const id = useId();
  const {
    data: accounts = [],
    isLoading,
    isError,
    refetch,
  } = useServiceAccounts();
  const available = accounts.filter((account) => !account.disabled);
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>Service account (optional)</Label>
      <p id={`${id}-description`} className="text-xs text-muted-foreground">
        {clientType === "mcp"
          ? "Choose the account whose permissions this client uses to call agents and MCP gateways. Agent sessions started through A2A belong to that account. Leave unset to manage its sessions using only tokens issued to this OAuth client."
          : "Choose the account whose permissions this client uses for LLM Proxy requests. LLM spend is attributed to that account. Leave unset to attribute spend only to this OAuth client."}
      </p>
      <ServiceAccountSelect
        id={id}
        ariaLabel="Service account"
        aria-describedby={`${id}-description`}
        className="w-full"
        value={value}
        onValueChange={onChange}
        disabled={isLoading || isError}
        accounts={available}
        placeholder="Choose a service account"
        noneOption={{
          label: "No service account",
          description:
            clientType === "mcp"
              ? "Manage agent sessions with this OAuth client’s tokens."
              : "LLM spend is attributed to this OAuth client.",
          icon: <CircleSlash className="size-3" aria-hidden />,
        }}
      />
      {isError && (
        <InlineNotice
          variant="error"
          action={
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => void refetch()}
            >
              Retry
            </Button>
          }
        >
          <AlertTriangle />
          <InlineNoticeText>Could not load service accounts.</InlineNoticeText>
        </InlineNotice>
      )}
    </div>
  );
}
