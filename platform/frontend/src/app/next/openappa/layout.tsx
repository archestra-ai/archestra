// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
"use client";

import { Mail, ShieldCheck } from "lucide-react";
import { FinishSetupHost } from "@/app/openappa/_parts/finish-setup-dialog";
import { Button } from "@/components/kit/button";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { PageBar } from "@/components/kit/page-header";
import { useConfig } from "@/lib/config/config.query";
import { notFound } from "@/lib/navigation";
import { GuardrailsColumn } from "./_parts/guardrails-page";

/**
 * /next: Guardrails. The product, or, without the licence it needs, the
 * page that says how to get it. The config is already in the shell, so
 * choosing between them costs no request.
 */
export default function NextGuardrailsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const {
    data: config,
    isPending,
    isLoadingError,
    error,
    refetch,
  } = useConfig();
  if (isPending) return null;
  if (isLoadingError) {
    return (
      <Shell>
        <LoadError
          title="Couldn't load Guardrails"
          error={error}
          onRetry={() => void refetch()}
        />
      </Shell>
    );
  }
  if (!config) notFound();
  // OpenAPPA is only ever off for want of a licence.
  if (!config.features.openappaEnabled) {
    const tier = config.smallTeamTier;
    return (
      <Shell>
        <EmptyCard
          icon={ShieldCheck}
          title="Stop your agents from leaking data"
          description={`OpenAPPA blocked every attack across 1,320 evaluations while agents still finished 89% of their tasks. Free for teams under ${tier.threshold} users; this instance has ${tier.userCount}.`}
          action={
            <Button asChild variant="primary">
              <a href={`mailto:${SALES_EMAIL}`}>
                <Mail aria-hidden />
                <span>{`Contact ${SALES_EMAIL}`}</span>
              </a>
            </Button>
          }
          secondaryAction={
            <Button asChild variant="ghost">
              <a href={OPENAPPA_URL} target="_blank" rel="noreferrer">
                About OpenAPPA
              </a>
            </Button>
          }
        />
      </Shell>
    );
  }
  return (
    <>
      {children}
      <FinishSetupHost />
    </>
  );
}

const SALES_EMAIL = "sales@archestra.ai";
const OPENAPPA_URL = "https://www.openappa.com/";

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title="All guardrails" />
      <GuardrailsColumn>{children}</GuardrailsColumn>
    </div>
  );
}
