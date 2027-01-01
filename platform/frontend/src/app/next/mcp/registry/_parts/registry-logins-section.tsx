"use client";

import { KeyRound } from "lucide-react";
import { useState } from "react";
import { formatRegistryServers } from "@/app/mcp/registry/_parts/mcp-catalog-form";
import type { McpCatalogFormValues } from "@/app/mcp/registry/_parts/mcp-catalog-form.types";
import type { McpCatalogFormState } from "@/app/mcp/registry/_parts/use-mcp-catalog-form";
import { ROW_REMOVE_ABOVE_LINK_CLASS } from "@/components/environment-variables-form-field";
import { Button } from "@/components/kit/button";
import { Dialog } from "@/components/kit/dialog";
import { Field, Input } from "@/components/kit/field";
import { RowList, RowListAdd, RowListItem } from "@/components/kit/row-list";
import { Section } from "@/components/kit/section";
import { Select } from "@/components/kit/select";
import { useK8sImagePullSecrets } from "@/lib/mcp/internal-mcp-catalog.query";
import { useOrchestrator } from "@/lib/mcp/use-orchestrator";

/** How the server's image is pulled from a private registry. */
export function RegistryLoginsSection({
  state,
}: {
  state: McpCatalogFormState;
}) {
  const { isDocker } = useOrchestrator();
  const secrets =
    state.form.watch("localConfig.imagePullSecrets") ?? ([] as PullSecret[]);
  const [dialog, setDialog] = useState<{ index: number | null } | null>(null);
  const edited =
    dialog?.index === null || dialog?.index === undefined
      ? undefined
      : secrets[dialog.index];
  return (
    <Section title="Private registries">
      <RowList
        add={
          <RowListAdd onClick={() => setDialog({ index: null })}>
            Add registry login
          </RowListAdd>
        }
      >
        {state.imagePullSecretFields.map((field, index) => {
          const secret = secrets[index];
          // Docker can't use these; they are listed above, to remove.
          if (!secret || (isDocker && secret.source === "existing")) {
            return null;
          }
          const name =
            secret.source === "existing" ? secret.name : secret.server;
          return (
            <RowListItem
              key={field.id}
              icon={<KeyRound aria-hidden />}
              title={<span className="font-mono">{name || "unnamed"}</span>}
              description={
                secret.source === "existing"
                  ? "Kubernetes Secret"
                  : secret.username
              }
              onOpen={() => setDialog({ index })}
              onRemove={() => state.removeImagePullSecret(index)}
              removeLabel={`Remove ${name || "registry login"}`}
              className={ROW_REMOVE_ABOVE_LINK_CLASS}
            />
          );
        })}
      </RowList>
      {dialog && (
        <RegistryLoginDialog
          initial={edited}
          allowExisting={!isDocker}
          onClose={() => setDialog(null)}
          onConfirm={(secret) => {
            if (dialog.index === null) state.appendImagePullSecret(secret);
            else state.updateImagePullSecret(dialog.index, secret);
            setDialog(null);
          }}
        />
      )}
    </Section>
  );
}

// ===

type PullSecret = NonNullable<
  NonNullable<McpCatalogFormValues["localConfig"]>["imagePullSecrets"]
>[number];

function RegistryLoginDialog({
  initial,
  allowExisting,
  onClose,
  onConfirm,
}: {
  initial: PullSecret | undefined;
  allowExisting: boolean;
  onClose: () => void;
  onConfirm: (secret: PullSecret) => void;
}) {
  const [draft, setDraft] = useState<PullSecret>(
    initial ?? { source: "credentials", server: "", username: "", email: "" },
  );
  const [tried, setTried] = useState(false);
  const { data: k8sSecrets = [] } = useK8sImagePullSecrets();
  const required = (value: string | undefined) =>
    tried && !value?.trim() ? "Required." : null;
  const complete =
    draft.source === "existing"
      ? !!draft.name.trim()
      : !!draft.server.trim() && !!draft.username.trim();
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={initial ? "Registry login" : "Add registry login"}
      onSubmit={(event) => {
        event.preventDefault();
        // The page's own form must not hear this submit.
        event.stopPropagation();
        setTried(true);
        if (complete) onConfirm(draft);
      }}
      footer={
        <>
          <Button type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary">
            {initial ? "Done" : "Add"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {allowExisting && (
          <Field label="Sign in with">
            <Select
              aria-label="Sign in with"
              value={draft.source}
              onValueChange={(source) =>
                setDraft(
                  source === "existing"
                    ? { source: "existing", name: "" }
                    : {
                        source: "credentials",
                        server: "",
                        username: "",
                        email: "",
                      },
                )
              }
              options={[
                { value: "credentials", label: "Username and password" },
                { value: "existing", label: "Kubernetes Secret" },
              ]}
            />
          </Field>
        )}
        {draft.source === "existing" ? (
          <Field label="Secret" error={required(draft.name)}>
            <Select
              aria-label="Secret"
              placeholder="Choose a secret"
              allowCustom
              value={draft.name || null}
              onValueChange={(name) => setDraft({ source: "existing", name })}
              options={k8sSecrets.map((secret) => {
                const servers = formatRegistryServers(secret.registryServers);
                return {
                  value: secret.name,
                  label: servers || secret.name,
                  description: servers ? secret.name : undefined,
                };
              })}
            />
          </Field>
        ) : (
          <>
            <Field label="Server" error={required(draft.server)}>
              <Input
                className="font-mono"
                placeholder="quay.io"
                autoComplete="off"
                value={draft.server}
                onChange={(event) =>
                  setDraft({ ...draft, server: event.target.value })
                }
              />
            </Field>
            <Field label="Username" error={required(draft.username)}>
              <Input
                autoComplete="off"
                value={draft.username}
                onChange={(event) =>
                  setDraft({ ...draft, username: event.target.value })
                }
              />
            </Field>
            <Field label="Password">
              <Input
                secret
                placeholder={initial ? "Saved, leave blank to keep" : undefined}
                value={draft.password ?? ""}
                onChange={(event) =>
                  setDraft({ ...draft, password: event.target.value })
                }
              />
            </Field>
            <Field label="Email" optional>
              <Input
                autoComplete="off"
                value={draft.email ?? ""}
                onChange={(event) =>
                  setDraft({ ...draft, email: event.target.value })
                }
              />
            </Field>
          </>
        )}
      </div>
    </Dialog>
  );
}
