// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
"use client";

import { Bot, MoreHorizontal, Pencil, ShieldUser, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { ChoiceCards } from "@/components/kit/choice-card";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import { Field, Input, Textarea } from "@/components/kit/field";
import { LoadError } from "@/components/kit/load-error";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import { Notice } from "@/components/kit/notice";
import {
  PAGE_COLUMN_CLASS,
  PageBar,
  PageTitle,
  TitleInput,
} from "@/components/kit/page-header";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useParams, useRouter } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import {
  useDeleteWorkloadIdentityProvider,
  useSaveWorkloadIdentityProvider,
  useWorkloadIdentityProviders,
  type WorkloadIdentityProvider,
  type WorkloadIdentityProviderBody,
} from "@/lib/workload-identity-provider.query";
import {
  WORKLOAD_IDENTITY_HREF,
  workloadIdentityProviderHref,
} from "./identity-provider-links";
import { trustedByHref } from "./workload-identity-list.ee";

type KeySource = WorkloadIdentityProvider["keySource"];

const KEY_SOURCES: { value: KeySource; title: string; description: string }[] =
  [
    {
      value: "issuer_metadata",
      title: "Issuer metadata",
      description:
        "Read from the issuer's OpenID Connect or OAuth metadata, at a public https URL.",
    },
    {
      value: "jwks_url",
      title: "JWK Set URL",
      description: "Fetched from a URL you give.",
    },
    {
      value: "inline_jwks",
      title: "Pasted JWK Set",
      description:
        "Public keys only, for an issuer this deployment can't reach.",
    },
  ];

const BACK = { label: "Workload identity", href: WORKLOAD_IDENTITY_HREF };

/** /next: a new workload identity provider, or the saved one in the URL. */
export function WorkloadIdentityProviderRoute({
  isNew,
  disabled,
}: {
  isNew: boolean;
  disabled: boolean;
}) {
  const { id } = useParams<{ id: string }>();
  const query = useWorkloadIdentityProviders({ enabled: !disabled });
  if (isNew) return <WorkloadIdentityProviderPage disabled={disabled} />;
  if (query.isPending && query.fetchStatus !== "idle") return null;
  const provider = query.data?.find((entry) => entry.id === id);
  if (provider)
    return (
      <WorkloadIdentityProviderPage
        key={provider.id}
        provider={provider}
        disabled={disabled}
      />
    );
  return (
    <>
      <PageBar back={BACK} />
      <div className={PAGE_COLUMN_CLASS}>
        {query.isError ? (
          <LoadError
            title="Couldn't load this provider"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : (
          <EmptyCard
            icon={Bot}
            title="This provider no longer exists"
            description="It was deleted, or the link is wrong."
          />
        )}
      </div>
    </>
  );
}

/**
 * One page for a workload identity provider, the same while it is added
 * and once it exists: its name, the issuer its tokens name, and where their
 * signing keys come from. A saved one also lists the credentials that trust
 * it. Changing the issuer or keys of a saved one revokes the tokens of every
 * credential that trusts it.
 */
function WorkloadIdentityProviderPage({
  provider,
  disabled,
}: {
  /** The saved provider; omitted on the New page. */
  provider?: WorkloadIdentityProvider;
  disabled: boolean;
}) {
  const isNew = !provider;
  const router = useRouter();
  const { data: canUpdate } = useHasPermissions({
    identityProvider: [isNew ? "create" : "update"],
  });
  const { data: canDelete } = useHasPermissions({
    identityProvider: ["delete"],
  });
  const editable = !disabled && canUpdate !== false;
  const save = useSaveWorkloadIdentityProvider();
  const remove = useDeleteWorkloadIdentityProvider();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const renameRequested = useRef(false);

  const saved = savedDraft(provider);
  const [edits, setEdits] = useState<Partial<Draft>>({});
  const draft: Draft = { ...saved, ...edits };
  const patch = (next: Partial<Draft>) => {
    if (editable) setEdits((current) => ({ ...current, ...next }));
  };
  const [tried, setTried] = useState(false);
  const changed = (field: keyof Draft) => draft[field] !== saved[field];
  const keysChanged =
    changed("keySource") ||
    (draft.keySource === "jwks_url" && changed("jwksUrl")) ||
    (draft.keySource === "inline_jwks" && changed("jwks"));
  const changes = isNew
    ? []
    : [
        ...(changed("name") ? ["Name"] : []),
        ...(changed("issuer") ? ["Issuer"] : []),
        ...(keysChanged ? ["Signing keys"] : []),
      ];

  const nameProblem = draft.name.trim() ? null : "Enter a name.";
  const issuerProblem = draft.issuer.trim() ? null : "Enter the issuer URL.";
  const jwksUrlProblem =
    draft.keySource === "jwks_url" && !draft.jwksUrl.trim()
      ? "Enter the JWK Set URL."
      : null;
  const parsedJwks =
    draft.keySource === "inline_jwks" ? parseJwks(draft.jwks) : null;
  const jwksProblem =
    draft.keySource === "inline_jwks" && !parsedJwks
      ? 'Paste a JWK Set: a JSON object with a "keys" list.'
      : null;
  const problem = nameProblem ?? issuerProblem ?? jwksUrlProblem ?? jwksProblem;

  const handleSave = async () => {
    setTried(true);
    if (!editable || problem || save.isPending) return;
    if (!isNew && changes.length === 0) return;
    const body: WorkloadIdentityProviderBody = {
      name: draft.name.trim(),
      issuer: draft.issuer.trim(),
      keySource: draft.keySource,
      jwksUrl: draft.keySource === "jwks_url" ? draft.jwksUrl.trim() : null,
      jwks: draft.keySource === "inline_jwks" ? parsedJwks : null,
    };
    const result = await save
      .mutateAsync({ id: provider?.id, body })
      // The request's own toast says what failed; the edits stay.
      .catch(() => null);
    if (!result) return;
    if (isNew) {
      router.push(workloadIdentityProviderHref(result.id));
      return;
    }
    setEdits({});
    setTried(false);
  };
  const discard = () => {
    setEdits({});
    setTried(false);
  };

  const refusal = disabled
    ? "Needs an enterprise license"
    : canUpdate === false
      ? "Your role can't change identity providers"
      : null;
  const deleteReason =
    refusal ??
    (canDelete === false
      ? "Your role can't delete identity providers"
      : provider && provider.trustedBy.length > 0
        ? "Delete the federated credentials that trust it first"
        : null);

  return (
    <>
      <PageBar
        back={BACK}
        actions={
          provider && (
            <Menu>
              <MenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  icon
                  aria-label="More actions"
                >
                  <MoreHorizontal aria-hidden />
                </Button>
              </MenuTrigger>
              <MenuContent
                align="end"
                onCloseAutoFocus={(event) => {
                  if (!renameRequested.current) return;
                  renameRequested.current = false;
                  event.preventDefault();
                  nameInput.current?.focus();
                  nameInput.current?.select();
                }}
              >
                <MenuItem
                  icon={<Pencil />}
                  reason={refusal}
                  onSelect={() => {
                    renameRequested.current = true;
                  }}
                >
                  Rename
                </MenuItem>
                <MenuItem
                  destructive
                  icon={<Trash2 />}
                  reason={deleteReason}
                  onSelect={() => setConfirmDelete(true)}
                >
                  Delete
                </MenuItem>
              </MenuContent>
            </Menu>
          )
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <UnsavedPageGuard changes={changes} onSave={() => void handleSave()} />
        <PageTitle
          title={
            editable ? (
              <TitleInput
                ref={nameInput}
                value={draft.name}
                onChange={(name) => patch({ name })}
                placeholder="Provider name"
                invalid={tried && !!nameProblem}
              />
            ) : (
              <h1 className="truncate text-2xl leading-8 font-medium text-strong">
                {provider?.name}
              </h1>
            )
          }
          error={tried ? nameProblem : null}
        />
        {provider && refusal && (
          <div className="pt-8">
            <Notice tone="info" title="You can view this provider">
              {refusal}.
            </Notice>
          </div>
        )}
        <fieldset
          disabled={!editable}
          className="m-0 min-w-0 border-0 p-0 pt-12 pb-16"
        >
          <SectionStack>
            <Section title="Issuer">
              <Card>
                <Field
                  label="Issuer URL"
                  hint="The tokens' iss claim, exactly."
                  error={tried ? issuerProblem : null}
                >
                  <Input
                    value={draft.issuer}
                    onChange={(event) => patch({ issuer: event.target.value })}
                    placeholder="https://acme.agents.example.com"
                    className="font-mono"
                  />
                </Field>
              </Card>
            </Section>

            <Section title="Signing keys">
              <div className="space-y-4">
                <ChoiceCards
                  aria-label="Signing keys"
                  options={KEY_SOURCES}
                  value={draft.keySource}
                  onValueChange={(keySource) => patch({ keySource })}
                  disabled={!editable}
                />
                {draft.keySource === "jwks_url" && (
                  <Card>
                    <Field
                      label="JWK Set URL"
                      error={tried ? jwksUrlProblem : null}
                    >
                      <Input
                        value={draft.jwksUrl}
                        onChange={(event) =>
                          patch({ jwksUrl: event.target.value })
                        }
                        placeholder="https://acme.agents.example.com/keys.json"
                        className="font-mono"
                      />
                    </Field>
                  </Card>
                )}
                {draft.keySource === "inline_jwks" && (
                  <Card>
                    <Field
                      label="JWK Set"
                      hint="Update them here when the issuer rotates its keys."
                      error={tried ? jwksProblem : null}
                    >
                      <Textarea
                        value={draft.jwks}
                        onChange={(event) =>
                          patch({ jwks: event.target.value })
                        }
                        rows={6}
                        placeholder='{"keys": [...]}'
                        className="font-mono text-xs"
                      />
                    </Field>
                  </Card>
                )}
              </div>
            </Section>

            {provider && (
              <Section title="Trusted by">
                {provider.trustedBy.length > 0 ? (
                  <RowList>
                    {provider.trustedBy.map((owner) => (
                      <RowListItem
                        key={`${owner.kind}:${owner.id}`}
                        icon={
                          owner.kind === "serviceAccount" ? (
                            <Bot aria-hidden />
                          ) : (
                            <ShieldUser aria-hidden />
                          )
                        }
                        title={owner.name}
                        description={
                          owner.kind === "serviceAccount"
                            ? "Service account"
                            : "OAuth client"
                        }
                        href={trustedByHref(owner)}
                      />
                    ))}
                  </RowList>
                ) : (
                  <Card>
                    <p className="text-sm text-muted-foreground">
                      No federated credential names it yet.
                    </p>
                  </Card>
                )}
              </Section>
            )}

            {!isNew && (changed("issuer") || keysChanged) && (
              <Notice tone="warning" title="Saving revokes tokens">
                Every credential that trusts this provider loses its tokens, and
                the agents they admitted are forgotten.
              </Notice>
            )}
          </SectionStack>
        </fieldset>

        {editable &&
          (isNew ? (
            <SaveBar
              create={{
                label: "Add provider",
                cancelHref: WORKLOAD_IDENTITY_HREF,
              }}
              problem={tried ? problem : null}
              saving={save.isPending}
              onSave={() => void handleSave()}
            />
          ) : (
            <SaveBar
              changes={changes}
              problem={tried ? problem : null}
              saving={save.isPending}
              onDiscard={discard}
              onSave={() => void handleSave()}
            />
          ))}
      </div>

      {provider && (
        <ConfirmDialog
          open={confirmDelete}
          onOpenChange={setConfirmDelete}
          title={`Delete ${provider.name}?`}
          description="No credential trusts it, so nothing stops working."
          isPending={remove.isPending}
          onConfirm={() =>
            remove.mutate(provider.id, {
              onSuccess: () => router.push(WORKLOAD_IDENTITY_HREF),
            })
          }
        />
      )}
    </>
  );
}

// === Internal helpers

type Draft = {
  name: string;
  issuer: string;
  keySource: KeySource;
  jwksUrl: string;
  jwks: string;
};

function savedDraft(provider: WorkloadIdentityProvider | undefined): Draft {
  return {
    name: provider?.name ?? "",
    issuer: provider?.issuer ?? "",
    keySource: provider?.keySource ?? "issuer_metadata",
    jwksUrl: provider?.jwksUrl ?? "",
    jwks: provider?.jwks ? JSON.stringify(provider.jwks, null, 2) : "",
  };
}

function parseJwks(text: string): WorkloadIdentityProviderBody["jwks"] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Array.isArray((parsed as { keys?: unknown }).keys)
  )
    return null;
  return parsed as WorkloadIdentityProviderBody["jwks"];
}
