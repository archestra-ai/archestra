"use client";

import { DocsPage, getDocsUrl, SecretsManagerType } from "@archestra/shared";
import { KeyRound, RefreshCw, Server } from "lucide-react";
import { useCallback, useEffect } from "react";
import { useSetSettingsAction } from "@/app/settings/layout";
import { EmptyState } from "@/components/empty-state";
import { ExternalDocsLink } from "@/components/external-docs-link";
import {
  SettingsBlock,
  SettingsSectionStack,
} from "@/components/settings/settings-block";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { PermissionButton } from "@/components/ui/permission-button";
import {
  useCheckSecretsConnectivity,
  useSecretsType,
} from "@/lib/secrets.query";

export default function SecretsSettingsPage() {
  const setActionButton = useSetSettingsAction();
  const { data: secretsType, isLoading } = useSecretsType();
  const checkConnectivityMutation = useCheckSecretsConnectivity();
  const usesVault = secretsType?.type === SecretsManagerType.Vault;

  // Without Vault the section list has no Secrets entry, but a bookmark or a
  // typed address still lands here: the layout names the page from its route,
  // and the page says why there is nothing to manage.

  const handleCheckConnectivity = useCallback(async () => {
    await checkConnectivityMutation.mutateAsync();
  }, [checkConnectivityMutation]);

  useEffect(() => {
    if (!usesVault) {
      setActionButton(null);
      return;
    }

    setActionButton(
      <PermissionButton
        permissions={{ organizationSettings: ["update"] }}
        size="sm"
        onClick={handleCheckConnectivity}
        disabled={checkConnectivityMutation.isPending}
      >
        {checkConnectivityMutation.isPending && (
          <RefreshCw className="h-4 w-4 animate-spin" />
        )}
        <span>Check Vault Connectivity</span>
      </PermissionButton>,
    );

    return () => setActionButton(null);
  }, [
    checkConnectivityMutation.isPending,
    usesVault,
    setActionButton,
    handleCheckConnectivity,
  ]);

  if (isLoading || !secretsType) {
    return null;
  }

  if (!usesVault) {
    return (
      <EmptyState
        icon={KeyRound}
        title="Nothing to manage here"
        className="rounded-lg border"
        description={
          <>
            This deployment keeps secrets encrypted in its database. This page
            shows the connection to Vault when Vault is the secrets manager.{" "}
            <ExternalDocsLink
              href={getDocsUrl(DocsPage.PlatformSecretsManagement)}
            >
              Learn more
            </ExternalDocsLink>
          </>
        }
      />
    );
  }

  return (
    <SettingsSectionStack>
      <SettingsBlock
        title={
          <span className="flex items-center gap-2">
            <Server className="h-4 w-4" />
            Secrets Storage
          </span>
        }
      >
        <div className="space-y-4">
          <div className="text-sm font-mono bg-muted p-3 rounded space-y-1">
            {Object.entries(secretsType.meta).map(([key, value]) => (
              <p key={key}>
                <span className="text-muted-foreground">{key}:</span> {value}
              </p>
            ))}
          </div>

          {checkConnectivityMutation.isError && (
            <InlineNotice variant="error">
              <span className="font-medium">Connection Failed</span>
              <InlineNoticeText>
                {checkConnectivityMutation.error?.message ||
                  "Failed to connect to Vault"}
              </InlineNoticeText>
            </InlineNotice>
          )}

          {checkConnectivityMutation.isSuccess &&
            checkConnectivityMutation.data && (
              <InlineNotice variant="neutral">
                <span className="font-medium">Connection Successful</span>
                <InlineNoticeText>
                  Found {checkConnectivityMutation.data.secretCount} secret
                  {checkConnectivityMutation.data.secretCount === 1 ? null : (
                    <span>s</span>
                  )}
                  .
                </InlineNoticeText>
              </InlineNotice>
            )}
        </div>
      </SettingsBlock>
    </SettingsSectionStack>
  );
}
