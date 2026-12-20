"use client";

import { Database, Loader2, Plug } from "lucide-react";
import { Button } from "@/components/kit/button";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { Notice } from "@/components/kit/notice";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { CardRow, RowCard } from "@/components/kit/row-card";
import { Skeleton } from "@/components/kit/skeleton";
import { Tooltip } from "@/components/kit/tooltip";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  useCheckSecretsConnectivity,
  useSecretsType,
} from "@/lib/secrets.query";
import { cn } from "@/lib/utils/tailwind";

/**
 * Where the organization's secrets are kept: the Vault the deployment
 * points at, with a check that it can be reached and read.
 */
export default function NextSecretsSettingsPage() {
  const secretsType = useSecretsType();
  const check = useCheckSecretsConnectivity();
  const { data: canUpdate } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const isVault = secretsType.data?.type === "Vault";
  const result = check.isSuccess ? check.data : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title="Secrets"
        actions={
          isVault && (
            <Tooltip
              content={
                canUpdate === false
                  ? "Your role can't check the connection"
                  : null
              }
            >
              <Button
                type="button"
                aria-disabled={canUpdate === false || undefined}
                disabled={check.isPending}
                onClick={() => {
                  if (canUpdate !== false) check.mutate();
                }}
              >
                {check.isPending ? (
                  <Loader2 aria-hidden className="animate-spin" />
                ) : (
                  <Plug aria-hidden />
                )}
                <span>Check connection</span>
              </Button>
            </Tooltip>
          )
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "space-y-3")}>
        {secretsType.isLoadingError ? (
          <LoadError
            title="Couldn't load where secrets are stored"
            error={secretsType.error}
            onRetry={() => void secretsType.refetch()}
          />
        ) : secretsType.isPending ? (
          <RowCard>
            {[0, 1].map((index) => (
              <div key={index} className="space-y-2 px-4 py-3">
                <Skeleton className="h-4 w-24" />
                <Skeleton className="h-4 w-56" />
              </div>
            ))}
          </RowCard>
        ) : !isVault || !secretsType.data ? (
          <EmptyCard
            icon={Database}
            title="Secrets are kept in the database"
            description="This deployment doesn't use Vault, so there is nothing to set here."
          />
        ) : (
          <>
            {result && (
              <Notice tone="success" title="Connected to Vault">
                {`Found ${result.secretCount} ${result.secretCount === 1 ? "secret" : "secrets"}.`}
              </Notice>
            )}
            {check.isSuccess && !check.data && (
              <Notice tone="error" title="Couldn't connect to Vault" />
            )}
            <RowCard>
              {Object.entries(secretsType.data.meta).map(([key, value]) => (
                <CardRow key={key} label={key} value={value} mono />
              ))}
            </RowCard>
          </>
        )}
      </div>
    </div>
  );
}
