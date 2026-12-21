"use client";

import { getRequiredOAuthAppCredentialState } from "@archestra/shared";
import { ArrowLeft, ArrowRight, Info, PackageX } from "lucide-react";
import { useRef } from "react";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
import { OpenAppaIcon } from "@/components/openappa-icon";
import { PageBackLink } from "@/components/page-back-link";
import { PageLayout } from "@/components/page-layout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Skeleton } from "@/components/ui/skeleton";
import { WizardFooter } from "@/components/wizard-footer";
import { useInternalMcpCatalogItem } from "@/lib/mcp/mcp-registry.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { useCanModifyCatalogItem } from "../../_parts/catalog-edit-access";
import {
  SETUP_STEPS,
  type SetupStepId,
  SetupStepper,
  TestConnectionStep,
  ToolsAndGuardrailsStep,
  useTestConnectionTarget,
} from "../../_parts/catalog-setup-wizard";
import { EditCatalogContent } from "../../_parts/edit-catalog-dialog";
import { GuardrailsChangeProgress } from "../../_parts/guardrails-change-progress";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { IdleHibernationSection } from "../../_parts/idle-hibernation-section";
// SPDX-SnippetEnd
import type { CatalogItem } from "../../_parts/mcp-server-card";
import { mcpServerTypeLabel } from "../../_parts/mcp-server-type";
import {
  SERVER_RULES_LABEL,
  ServerRulesButton,
} from "../../_parts/server-rules-launch";

export function McpCatalogItemEditPage({ id }: { id: string }) {
  // The one item this page shows, by id, with its list figures (tool count,
  // the caller's actions) — not the whole registry.
  const { data: itemById, isPending } = useInternalMcpCatalogItem(id);
  // An app's backing entry is never listed in the registry; its id opens
  // nothing here, as it did when the page looked the item up in the list.
  const item = itemById && itemById.serverType !== "app" ? itemById : undefined;
  const { missingClientId, missingClientSecret } =
    getRequiredOAuthAppCredentialState({
      serverType: item?.serverType,
      oauthConfig:
        item?.awsIamConfig ||
        item?.workloadGrantConfig ||
        item?.enterpriseManagedConfig
          ? undefined
          : item?.oauthConfig,
      hasSavedSecret: Boolean(item?.clientSecretId),
    });
  const needsOAuthClientCredentials = missingClientId || missingClientSecret;
  const navigation = useSetupNavigation(needsOAuthClientCredentials);

  return (
    <PageLayout
      maxWidth="wizard"
      contentOverflowX="clip"
      icon={
        item ? (
          <McpCatalogIcon icon={item.icon} catalogId={item.id} size={24} />
        ) : undefined
      }
      title={
        item ? (
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate">Edit {item.name}</span>
            <Badge variant="secondary" className="capitalize font-normal">
              {item.serverType === "desktop_mcp"
                ? mcpServerTypeLabel(item.serverType)
                : item.serverType}
            </Badge>
          </span>
        ) : (
          <span>Edit MCP Server</span>
        )
      }
      documentTitle={item ? `Edit ${item.name}` : "Edit MCP Server"}
      description={
        item
          ? "Configure the server, test the connection, review its tools, and set guardrails."
          : undefined
      }
      backLink={
        <PageBackLink href={`/mcp/registry/${id}`}>Back to server</PageBackLink>
      }
      actionButton={
        item ? (
          <SetupStepper
            allReached
            activeStep={navigation.step}
            onStepClick={navigation.goToStep}
          />
        ) : undefined
      }
    >
      {isPending ? (
        <div className="space-y-4">
          <Skeleton className="h-8 w-64" />
          <Skeleton className="h-96 w-full rounded-xl" />
        </div>
      ) : !item ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <PackageX />
            </EmptyMedia>
            <EmptyTitle>Server not found</EmptyTitle>
            <EmptyDescription>
              This MCP server is not in the registry. It may have been removed.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <SetupWizard
          item={item}
          navigation={navigation}
          needsOAuthClientCredentials={needsOAuthClientCredentials}
        />
      )}
    </PageLayout>
  );
}

function SetupWizard({
  item,
  navigation,
  needsOAuthClientCredentials,
}: {
  item: CatalogItem;
  navigation: ReturnType<typeof useSetupNavigation>;
  needsOAuthClientCredentials: boolean;
}) {
  const router = useRouter();
  const { step, nextStep, prevStep, goToStep } = navigation;

  // Without a connection the test step's own Install button is the step's
  // single CTA — hide the Next button so the two don't compete.
  // A desktop MCP installation waits until the MCP bridge on the user's
  // computer runs the server, which can be later, so Next stays as the way on.
  const { target: testTarget } = useTestConnectionTarget(item);
  const hideNext =
    step === "test" && !testTarget && item.serverType !== "desktop_mcp";

  const detailHref = `/mcp/registry/${item.id}`;
  // The last step's Guardrails action is the one the server's page and the
  // registry row offer its editors: Edit Guardrails, the server's own rules
  // file through the APPA Keeper while MCP Guardrails Self-Service is on.
  // A change through the whole policy would land in the policy's own file
  // instead, so there is no other launch here; the button shows nothing
  // while self-service is off or its state is not known yet.
  const { canModify } = useCanModifyCatalogItem(item);
  // Which of the configuration step's two submit buttons asked for the save
  // in flight: "Save" finishes on the server's page (one field changed is one
  // save, not a walk through the remaining steps), "Save & Continue" moves on
  // to the test. Set in the button's click, which runs before the form's
  // submit; Enter in a field clicks the form's first submit button, Save.
  const saveIntentRef = useRef<"finish" | "continue">("continue");

  return (
    <div className="space-y-6">
      <GuardrailsChangeProgress catalogId={item.id} server={item.name} />
      {step === "configuration" && (
        <div className="flex flex-col gap-4">
          {/* SPDX-SnippetBegin */}
          {/* SPDX-SnippetCopyrightText: 2026 Archestra Inc. */}
          {/* SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */}
          <IdleHibernationSection item={item} />
          {/* SPDX-SnippetEnd */}
          <EditCatalogContent
            item={item}
            onClose={() => {}}
            keepOpenOnSave
            // Saving is the point at which this step is done, so move on — or,
            // for a plain Save, back to the server's page. The navigation is
            // the save's confirmation; no toast.
            onSaved={() => {
              if (saveIntentRef.current === "finish") router.push(detailHref);
              else goToStep("test");
            }}
            // Save is on every step that has something to save: it writes and
            // returns to the server's page — once clean it just returns. The
            // step's own "Save & Continue" stays the primary CTA; Discard is
            // the secondary escape hatch.
            footer={({
              isDirty,
              isSaving,
              hasBlockingErrors,
              detailsOnly,
              onReset,
            }) => {
              const savingWith = isSaving ? saveIntentRef.current : null;
              const cannotSetOAuthClientCredentials =
                needsOAuthClientCredentials && detailsOnly;
              return (
                <WizardFooter
                  notice={
                    cannotSetOAuthClientCredentials ? (
                      <InlineNotice variant="info">
                        <Info aria-hidden="true" />
                        <span className="font-medium">
                          OAuth credentials needed
                        </span>
                        <InlineNoticeText>
                          Ask someone who can change this server’s connection
                          settings to add the Client ID and Client Secret.
                        </InlineNoticeText>
                      </InlineNotice>
                    ) : undefined
                  }
                >
                  <div>
                    {(isDirty || isSaving) && (
                      <Button
                        size="sm"
                        variant="outline"
                        type="button"
                        onClick={onReset}
                        disabled={isSaving}
                      >
                        Discard changes
                      </Button>
                    )}
                  </div>
                  {/* The form clears its dirty state as soon as the save is
                      submitted, so `isSaving` has to be checked first —
                      otherwise the buttons flip to their clean faces
                      mid-save. */}
                  <div className="flex items-center gap-2">
                    {savingWith === "finish" ? (
                      <Button
                        size="sm"
                        type="submit"
                        variant="outline"
                        disabled
                      >
                        <span>Saving...</span>
                      </Button>
                    ) : isDirty || isSaving ? (
                      <Button
                        size="sm"
                        type="submit"
                        variant="outline"
                        disabled={hasBlockingErrors || isSaving}
                        onClick={() => {
                          saveIntentRef.current = "finish";
                        }}
                      >
                        Save
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        type="button"
                        variant="outline"
                        onClick={() => router.push(detailHref)}
                      >
                        Save
                      </Button>
                    )}
                    {savingWith === "continue" ? (
                      <Button size="sm" type="submit" disabled>
                        <span>Saving...</span>
                      </Button>
                    ) : isDirty || isSaving ? (
                      <Button
                        size="sm"
                        type="submit"
                        disabled={
                          hasBlockingErrors ||
                          isSaving ||
                          cannotSetOAuthClientCredentials
                        }
                        onClick={() => {
                          saveIntentRef.current = "continue";
                        }}
                      >
                        <span>Save & Continue</span>
                        <ArrowRight className="h-4 w-4" />
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        type={
                          needsOAuthClientCredentials &&
                          !cannotSetOAuthClientCredentials
                            ? "submit"
                            : "button"
                        }
                        disabled={cannotSetOAuthClientCredentials}
                        onClick={() => {
                          if (needsOAuthClientCredentials) {
                            saveIntentRef.current = "continue";
                          } else {
                            goToStep("test");
                          }
                        }}
                      >
                        <span>Test Connection</span>
                        <ArrowRight className="h-4 w-4" />
                      </Button>
                    )}
                  </div>
                </WizardFooter>
              );
            }}
          />
        </div>
      )}

      {step === "test" && <TestConnectionStep item={item} />}

      {step === "tools" && <ToolsAndGuardrailsStep item={item} />}

      {/* The configuration step carries its CTA inside the form footer. */}
      {step !== "configuration" && (
        <WizardFooter>
          <div>
            {prevStep && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => goToStep(prevStep.id)}
              >
                <ArrowLeft className="h-4 w-4" />
                {prevStep.title}
              </Button>
            )}
          </div>
          {nextStep ? (
            !hideNext && (
              <Button size="sm" onClick={() => goToStep(nextStep.id)}>
                {nextStep.title}
                <ArrowRight className="h-4 w-4" />
              </Button>
            )
          ) : (
            <div className="flex items-center gap-2">
              {canModify && (
                <ServerRulesButton variant="outline" size="sm" catalog={item}>
                  <OpenAppaIcon />
                  <span>{SERVER_RULES_LABEL}</span>
                </ServerRulesButton>
              )}
              <Button size="sm" onClick={() => router.push(detailHref)}>
                Finish
              </Button>
            </div>
          )}
        </WizardFooter>
      )}
    </div>
  );
}

function useSetupNavigation(needsOAuthClientCredentials: boolean) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const stepParam = searchParams.get("step");
  const requestedStep: SetupStepId = SETUP_STEPS.some(
    (candidate) => candidate.id === stepParam,
  )
    ? (stepParam as SetupStepId)
    : stepParam === "guardrails"
      ? "tools"
      : "configuration";
  const step =
    needsOAuthClientCredentials && requestedStep === "test"
      ? "configuration"
      : requestedStep;
  const stepIndex = SETUP_STEPS.findIndex((candidate) => candidate.id === step);

  return {
    step,
    nextStep: SETUP_STEPS[stepIndex + 1],
    prevStep: SETUP_STEPS[stepIndex - 1],
    goToStep: (target: SetupStepId) => {
      const params = new URLSearchParams(searchParams.toString());
      params.set("step", target);
      router.replace(`${pathname}?${params.toString()}`, { scroll: false });
    },
  };
}
