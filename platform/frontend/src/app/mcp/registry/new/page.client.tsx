"use client";

import { MCP_CATALOG_CLONE_QUERY_PARAM } from "@archestra/shared";
import { ArrowLeft, Copy, PencilRuler, Search } from "lucide-react";
import { useMemo, useState } from "react";
import type { UseFormReturn } from "react-hook-form";
import Link from "@/components/link";
import { PageBackLink } from "@/components/page-back-link";
import { PageLayout } from "@/components/page-layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { WizardFooter } from "@/components/wizard-footer";
import { useFeature } from "@/lib/config/config.query";
import {
  CATALOG_NAME_CONFLICT_CODE,
  getCatalogMutationErrorCode,
  REMOTE_SERVER_URL_NOT_ALLOWED_CODE,
  useCreateInternalMcpCatalogItem,
} from "@/lib/mcp/internal-mcp-catalog.query";
import { useInternalMcpCatalogItem } from "@/lib/mcp/mcp-registry.query";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { useServerRulesCarryOver } from "@/lib/openappa-github-sync.query";
import { useOrganization } from "@/lib/organization.query";
import { ArchestraCatalogTab } from "../_parts/archestra-catalog-tab";
import { useCanModifyCatalogItem } from "../_parts/catalog-edit-access";
import { SetupStepper } from "../_parts/catalog-setup-wizard";
import { McpCatalogForm } from "../_parts/mcp-catalog-form";
import type { McpCatalogFormValues } from "../_parts/mcp-catalog-form.types";
import {
  buildCloneFormValues,
  transformFormToApiData,
} from "../_parts/mcp-catalog-form.utils";

type SourceSubStep = "source" | "configure";

export default function NewMcpCatalogItemPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const createMutation = useCreateInternalMcpCatalogItem();
  const { data: organization, isPending: isOrganizationPending } =
    useOrganization();

  // When the org disables the online catalog, the source-selection step is
  // skipped entirely and the manual create form opens directly. Fail closed:
  // if the org read is missing (error/stale), honor the disable rather than
  // exposing the public catalog against an admin's intent.
  const catalogEnabled = organization?.onlineMcpCatalogEnabled === true;

  // ?clone=<catalogId> seeds the form from an existing item (used by the
  // Clone action on the item detail page) and skips the source step.
  const cloneSourceId = searchParams.get(MCP_CATALOG_CLONE_QUERY_PARAM);
  const { data: cloneItem } = useInternalMcpCatalogItem(cloneSourceId);
  const cloneSource = cloneItem ?? undefined;
  // A source with Guardrails rules of its own: saving the clone copies them
  // for it, whoever saves it.
  const openappaEnabled = useFeature("openappaEnabled") === true;
  const carryOver = useServerRulesCarryOver(
    openappaEnabled && cloneSource ? cloneSource.id : null,
  ).data;
  // The backend copies the source's stored secrets into the clone only for a
  // caller who may edit the source, the same rule as this check.
  const { canModify: inheritsSecrets } = useCanModifyCatalogItem(cloneSource);
  // Memoized: the form resets itself whenever its `formValues` prop changes
  // identity, so rebuilding this object on every render (e.g. the re-render
  // from the create mutation entering its pending state) would wipe the
  // user's edits back to the pre-filled clone values.
  const cloneValues = useMemo(
    () => (cloneSource ? buildCloneFormValues(cloneSource) : undefined),
    [cloneSource],
  );

  const [step, setStep] = useState<SourceSubStep>(
    cloneSourceId ? "configure" : "source",
  );
  const [browsingCatalog, setBrowsingCatalog] = useState(false);
  const [prefilledValues, setPrefilledValues] = useState<
    McpCatalogFormValues | undefined
  >(undefined);

  const onSubmit = (
    values: McpCatalogFormValues,
    form: UseFormReturn<McpCatalogFormValues>,
  ) => {
    const apiData = {
      ...transformFormToApiData(values),
      // Record clone lineage (null for a plain "Add Server").
      clonedFrom: cloneSource ? cloneSource.id : null,
    };
    createMutation.mutate(apiData, {
      onSuccess: (createdItem) => {
        if (!createdItem) return;
        // Continue the setup wizard on the created item: test the connection,
        // review tools, configure guardrails.
        router.push(`/mcp/registry/${createdItem.id}/edit?step=test`);
      },
      onError: (error) => {
        // Network-policy rejections point at the Server URL — show them
        // inline on that field rather than as a toast (the mutation's shared
        // onError intentionally skips the toast for this code). Without this,
        // e.g. binding a clone to an environment whose egress policy blocks
        // the cloned URL failed with no feedback at all.
        if (
          getCatalogMutationErrorCode(error) ===
          REMOTE_SERVER_URL_NOT_ALLOWED_CODE
        ) {
          form.setError("serverUrl", {
            type: "server",
            message:
              error instanceof Error
                ? error.message
                : "Server URL is not allowed by the environment's network policy.",
          });
        }
        // A taken name points at the Name field, as the edit dialog does.
        // The mutation skips its toast for this code.
        if (getCatalogMutationErrorCode(error) === CATALOG_NAME_CONFLICT_CODE) {
          form.setError("name", {
            type: "server",
            message:
              error instanceof Error
                ? error.message
                : "An MCP server with this name already exists in this environment. Rename it first.",
          });
        }
      },
    });
  };

  const handleSelectFromCatalog = (formValues: McpCatalogFormValues) => {
    setPrefilledValues(formValues);
    setBrowsingCatalog(false);
    setStep("configure");
  };

  return (
    <PageLayout
      // Both short enough to sit whole beside the step indicator.
      title="Add MCP Server"
      description="Available to install once added."
      backLink={<PageBackLink href="/mcp/registry">MCP Registry</PageBackLink>}
      actionButton={<SetupStepper activeStep="configuration" />}
      maxWidth="wizard"
      contentOverflowX="clip"
    >
      <div className="space-y-6">
        {/* Resolve the catalog setting before rendering so a disabled org never
            flashes the source chooser before falling back to the form. */}
        {isOrganizationPending ? null : (
          <>
            {catalogEnabled && step === "source" && !browsingCatalog && (
              <div className="grid gap-4 sm:grid-cols-2">
                <UnstyledButton
                  type="button"
                  className="text-left"
                  onClick={() => {
                    setPrefilledValues(undefined);
                    setStep("configure");
                  }}
                >
                  <Card className="h-full transition-colors hover:border-primary/50 hover:bg-muted/40">
                    <CardHeader>
                      <div className="mb-1 flex h-10 w-10 items-center justify-center rounded-lg bg-muted">
                        <PencilRuler className="h-5 w-5" />
                      </div>
                      <CardTitle>Start from scratch</CardTitle>
                      <CardDescription>
                        Configure a custom MCP server manually — remote URL,
                        self-hosted command, or an MCP server installed on a
                        user&apos;s device.
                      </CardDescription>
                    </CardHeader>
                  </Card>
                </UnstyledButton>
                <UnstyledButton
                  type="button"
                  className="text-left"
                  onClick={() => setBrowsingCatalog(true)}
                >
                  <Card className="h-full transition-colors hover:border-primary/50 hover:bg-muted/40">
                    <CardHeader>
                      <div className="mb-1 flex h-10 w-10 items-center justify-center rounded-lg bg-muted">
                        <Search className="h-5 w-5" />
                      </div>
                      <CardTitle>Select from Online Catalog</CardTitle>
                      <CardDescription>
                        Pick a server from the public catalog to pre-fill the
                        configuration.
                      </CardDescription>
                    </CardHeader>
                  </Card>
                </UnstyledButton>
              </div>
            )}

            {catalogEnabled && step === "source" && browsingCatalog && (
              <div className="space-y-3">
                <ArchestraCatalogTab onSelectServer={handleSelectFromCatalog} />
              </div>
            )}

            {(!catalogEnabled || step === "configure") && (
              <div className="flex flex-col">
                <McpCatalogForm
                  mode="create"
                  wizardPanel
                  onSubmit={onSubmit}
                  formValues={prefilledValues ?? cloneValues}
                  inheritSecretsFrom={inheritsSecrets ? cloneSource : undefined}
                  notice={
                    cloneSource ? (
                      <Alert>
                        <Copy className="h-4 w-4" />
                        <AlertDescription>
                          Cloning "{cloneSource.name}" — its configuration is
                          pre-filled here.{" "}
                          {inheritsSecrets
                            ? "Its saved secrets are copied to the new entry."
                            : "Its saved secrets are not copied; enter your own."}{" "}
                          Adjust anything you like, then save to create a new
                          registry entry.
                        </AlertDescription>
                        {carryOver?.carried ? (
                          <AlertDescription>
                            {carryOver.delivery === "pull_request"
                              ? "Its Guardrails rules are copied to the clone when you save, through a pull request on the policy repository that merges by itself."
                              : "Its Guardrails rules are copied to the clone when you save."}
                          </AlertDescription>
                        ) : null}
                      </Alert>
                    ) : undefined
                  }
                  footer={({ hasBlockingErrors }) => (
                    <WizardFooter>
                      {cloneSourceId || !catalogEnabled ? (
                        <Button
                          variant="outline"
                          size="sm"
                          type="button"
                          asChild
                        >
                          <Link href="/mcp/registry">Cancel</Link>
                        </Button>
                      ) : (
                        <Button
                          variant="outline"
                          size="sm"
                          type="button"
                          onClick={() => setStep("source")}
                        >
                          <ArrowLeft className="h-4 w-4" />
                          Back
                        </Button>
                      )}
                      <Button
                        type="submit"
                        size="sm"
                        disabled={createMutation.isPending || hasBlockingErrors}
                      >
                        {createMutation.isPending ? "Adding..." : "Add Server"}
                      </Button>
                    </WizardFooter>
                  )}
                />
              </div>
            )}
          </>
        )}
      </div>
    </PageLayout>
  );
}
