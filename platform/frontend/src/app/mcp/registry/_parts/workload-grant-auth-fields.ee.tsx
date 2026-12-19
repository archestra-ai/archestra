// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
"use client";

import type { UseFormReturn } from "react-hook-form";
import { CopyableCode } from "@/components/copyable-code";
import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { useFeature } from "@/lib/config/config.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useActiveOrganizationId } from "@/lib/organization.query";
import type { McpCatalogFormValues } from "./mcp-catalog-form.types";

/**
 * Workload Authorization Grant sign-in for a remote server: what the server's
 * authorization server must trust, and what each agent's grant asks for.
 */
export function WorkloadGrantAuthFields(props: {
  form: UseFormReturn<McpCatalogFormValues>;
}) {
  const { form } = props;
  const appName = useAppName();
  const issuerBase = useFeature("agentIdentityWorkloadGrant")?.issuerBase;
  const { data: organizationId } = useActiveOrganizationId();
  const spiffe = useFeature("agentIdentitySpiffe");
  const usesProvider = Boolean(
    form.watch("workloadGrantConfig.providerTokenEndpoint")?.trim(),
  );
  const issuer =
    issuerBase && organizationId ? `${issuerBase}/${organizationId}` : null;
  return (
    <div className="space-y-4 border-t pt-5">
      <p className="text-sm text-muted-foreground">
        Each agent that makes a call gets a short-lived grant naming it, and the
        server&apos;s authorization server exchanges it for an access token.
        That server decides which agents may call. No user and no secret is
        involved.
      </p>
      {usesProvider && spiffe && (
        <div className="space-y-2 rounded-md border bg-muted/30 p-3 text-sm text-muted-foreground">
          <p>
            At the workload identity provider, trust this SPIFFE issuer for the
            agents&apos; JWT-SVIDs.
          </p>
          <CopyableCode value={spiffe.issuer} />
        </div>
      )}
      {!usesProvider && issuer && (
        <div className="space-y-2 rounded-md border bg-muted/30 p-3 text-sm text-muted-foreground">
          <p>
            At the authorization server, add this workload identity provider
            issuer. Its keys are found from the issuer&apos;s metadata.
          </p>
          <CopyableCode value={issuer} />
          <p>
            Each agent&apos;s grant names its agent ID. Listing the
            server&apos;s tools names <code>platform</code>.
          </p>
        </div>
      )}
      <FormField
        control={form.control}
        name="workloadGrantConfig.scopes"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Scopes (Optional)</FormLabel>
            <FormControl>
              <Input
                placeholder="tickets:read tickets:write"
                className="font-mono"
                {...field}
                value={field.value ?? ""}
              />
            </FormControl>
            <FormDescription>
              Separated by spaces. The authorization server may grant fewer.
            </FormDescription>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        control={form.control}
        name="workloadGrantConfig.authorizationServer"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Authorization Server (Optional)</FormLabel>
            <FormControl>
              <Input
                placeholder="https://auth.example.com"
                className="font-mono"
                {...field}
                value={field.value ?? ""}
              />
            </FormControl>
            <FormDescription>
              Its issuer URL. Leave empty when the server&apos;s metadata names
              it.
            </FormDescription>
            <FormMessage />
          </FormItem>
        )}
      />
      <TextField
        form={form}
        name="workloadGrantConfig.accessTokenScopes"
        label="Access Token Scopes (Optional)"
        placeholder="tickets:read"
        description="Asked for with the token request, to get fewer scopes than the grant asserts. Leave empty to let the authorization server grant from the grant's scopes."
      />
      <TextField
        form={form}
        name="workloadGrantConfig.audience"
        label="Grant Audience (Optional)"
        placeholder="https://auth.example.com"
        description="Leave empty to use the authorization server's issuer URL, as most expect."
      />
      <div className="space-y-4 rounded-md border p-3">
        <p className="text-sm text-muted-foreground">
          To have another workload identity provider issue the grants, enter its
          token endpoint. {appName} trades each agent&apos;s JWT-SVID for a
          grant there, and the authorization server trusts that provider instead
          of {appName}.
        </p>
        <TextField
          form={form}
          name="workloadGrantConfig.providerTokenEndpoint"
          label="Workload Identity Provider Token Endpoint (Optional)"
          placeholder="https://wip.example.com/token"
        />
        <TextField
          form={form}
          name="workloadGrantConfig.subjectTokenAudience"
          label="JWT-SVID Audience (Optional)"
          placeholder="https://wip.example.com"
          description="The audience the provider expects on the agent's JWT-SVID. Leave empty to use the token endpoint's origin."
        />
      </div>
    </div>
  );
}

function TextField(props: {
  form: UseFormReturn<McpCatalogFormValues>;
  name:
    | "workloadGrantConfig.accessTokenScopes"
    | "workloadGrantConfig.audience"
    | "workloadGrantConfig.providerTokenEndpoint"
    | "workloadGrantConfig.subjectTokenAudience";
  label: string;
  placeholder: string;
  description?: string;
}) {
  return (
    <FormField
      control={props.form.control}
      name={props.name}
      render={({ field }) => (
        <FormItem>
          <FormLabel>{props.label}</FormLabel>
          <FormControl>
            <Input
              placeholder={props.placeholder}
              className="font-mono"
              {...field}
              value={field.value ?? ""}
            />
          </FormControl>
          {props.description && (
            <FormDescription>{props.description}</FormDescription>
          )}
          <FormMessage />
        </FormItem>
      )}
    />
  );
}
