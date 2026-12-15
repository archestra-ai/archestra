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
  const issuer =
    issuerBase && organizationId ? `${issuerBase}/${organizationId}` : null;
  return (
    <div className="space-y-4 border-t pt-5">
      <p className="text-sm text-muted-foreground">
        {appName} signs a short-lived grant naming the agent that makes the
        call, and the server&apos;s authorization server exchanges it for an
        access token. That server decides which agents may call. No user and no
        secret is involved.
      </p>
      {issuer && (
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
    </div>
  );
}
