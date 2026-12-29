"use client";

import {
  BLOB_PROVIDER_TYPE_LABELS,
  type BlobProviderType,
  FILESYSTEM_BLOB_PROVIDER_VOLUME,
} from "@archestra/shared";
import {
  FileSpreadsheet,
  Loader2,
  MoreHorizontal,
  Pencil,
  Plug,
  Trash2,
} from "lucide-react";
import { useRef, useState } from "react";
import { providerKind } from "@/app/settings/blob-providers/_parts/blob-providers-table";
import {
  BLOB_PROVIDER_AUTH_HINTS,
  BLOB_PROVIDER_AUTH_LABELS,
  BLOB_PROVIDER_TYPE_HINTS,
  BLOB_PROVIDER_TYPES,
  type BlobProviderFormValues,
  useBlobProviderForm,
} from "@/app/settings/blob-providers/_parts/use-blob-provider-form";
import { BlobProviderLogo } from "@/components/blob-provider-logo";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { ChoiceCards } from "@/components/kit/choice-card";
import { Field, Input, Textarea } from "@/components/kit/field";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import { Notice } from "@/components/kit/notice";
import {
  PAGE_COLUMN_CLASS,
  PageBar,
  PageTitle,
  TitleInput,
} from "@/components/kit/page-header";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { Select } from "@/components/kit/select";
import { Switch } from "@/components/kit/switch";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import { useHasPermissions } from "@/lib/auth/auth.query";
import type { BlobProvider } from "@/lib/blob-provider.query";
import { useRouter } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import {
  BLOB_PROVIDERS_HREF,
  blobProviderHref,
  TestResultChip,
} from "./blob-provider-facts";
import { DeleteBlobProviderDialog } from "./delete-blob-provider-dialog";
import { useBlobProviderTests } from "./use-blob-provider-tests";

/**
 * One page for a blob provider, the same while it is added and once it
 * exists. Saving first writes and deletes a test object; a failed test
 * shows the provider's own error and can be saved anyway. Credentials are
 * write-only: a stored one is kept unless a new value is typed.
 */
export function BlobProviderPage({
  provider: initialProvider,
  providers,
}: {
  /** The saved provider; omitted on the New page. */
  provider?: BlobProvider;
  /** Every provider, for moving what writes here before a delete. */
  providers: BlobProvider[];
}) {
  const router = useRouter();
  const isNew = !initialProvider;
  // After a save the page shows what was saved, before the list refetches.
  const [provider, setProvider] = useState(initialProvider ?? null);
  const [revision, setRevision] = useState(0);
  const { data: canManage } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const { data: canSetUpExport } = useHasPermissions({
    costExport: ["create"],
    usage: ["read"],
  });
  const editable = canManage !== false;
  const tests = useBlobProviderTests();
  const [deleting, setDeleting] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const renameRequested = useRef(false);
  const refusal = editable ? null : "Your role can't change blob providers";

  return (
    <>
      <PageBar
        back={{ label: "Blob providers", href: BLOB_PROVIDERS_HREF }}
        actions={
          provider && (
            <>
              <Button
                type="button"
                aria-disabled={!editable || undefined}
                disabled={tests.testingIds.has(provider.id)}
                onClick={() => {
                  if (editable) void tests.run([provider]);
                }}
              >
                {tests.testingIds.has(provider.id) ? (
                  <Loader2 aria-hidden className="animate-spin" />
                ) : (
                  <Plug aria-hidden />
                )}
                <span>Test connection</span>
              </Button>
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
                    icon={<FileSpreadsheet />}
                    reason={
                      canSetUpExport === false
                        ? "Your role can't set up cost exports"
                        : null
                    }
                    onSelect={() =>
                      router.push(
                        `/llm/cost-exports?new=1&blobProviderId=${provider.id}`,
                      )
                    }
                  >
                    Set up cost export
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem
                    destructive
                    icon={<Trash2 />}
                    reason={refusal}
                    onSelect={() => setDeleting(true)}
                  >
                    Delete
                  </MenuItem>
                </MenuContent>
              </Menu>
            </>
          )
        }
      />
      <ProviderForm
        key={`${provider?.id ?? "new"}-${revision}`}
        provider={provider}
        editable={editable}
        refusal={refusal}
        nameInput={nameInput}
        chips={
          provider && (
            <>
              <Chip icon={<BlobProviderLogo type={provider.type} size={14} />}>
                {providerKind(provider)}
              </Chip>
              <TestResultChip
                testing={tests.testingIds.has(provider.id)}
                result={tests.results[provider.id]}
              />
            </>
          )
        }
        onSaved={(saved) => {
          if (isNew) {
            router.push(blobProviderHref(saved.id));
            return;
          }
          setProvider(saved);
          setRevision((current) => current + 1);
        }}
      />
      {provider && (
        <DeleteBlobProviderDialog
          target={deleting ? provider : null}
          providers={providers}
          onClose={() => setDeleting(false)}
          onDeleted={() => router.push(BLOB_PROVIDERS_HREF)}
        />
      )}
    </>
  );
}

// === Internal helpers

function ProviderForm({
  provider,
  editable,
  refusal,
  nameInput,
  chips,
  onSaved,
}: {
  provider: BlobProvider | null;
  editable: boolean;
  refusal: string | null;
  nameInput: React.Ref<HTMLInputElement>;
  chips: React.ReactNode;
  onSaved: (saved: BlobProvider) => void;
}) {
  const isNew = !provider;
  const form = useBlobProviderForm({ open: true, provider, onSaved });
  const { values, set, keepsStored, saving, failure, submit } = form;
  const text = form.input;
  const field = (name: keyof BlobProviderFormValues) => ({
    id: `${form.id}-${name}`,
    error: form.errorFor(name),
  });

  const isS3 = values.type === "s3";
  const isAzure = values.type === "azure_blob";
  const isFilesystem = values.type === "filesystem";
  const assumeRole = isS3 && values.authMethod === "assume_role";
  const s3Keys = isS3 && values.authMethod === "access_key";
  const usesSessionToken = form.secretFields.includes("sessionToken");
  const advancedFields: (keyof BlobProviderFormValues)[] = assumeRole
    ? [...ADVANCED_FIELDS, "accessKeyId", "secretAccessKey"]
    : [...ADVANCED_FIELDS];
  const [advancedOpened, setAdvancedOpened] = useState(false);
  const advancedOpen =
    advancedOpened ||
    providerUsesAdvanced(provider) ||
    advancedFields.some((name) => !!values[name]) ||
    advancedFields.some((name) => !!form.errorFor(name));

  const secretHint = keepsStored
    ? "Stored. Leave empty to keep it."
    : "Stored in the secrets manager, never shown again.";

  const changes = isNew
    ? []
    : SECTION_ORDER.filter((section) =>
        form.changed.some(
          (name) => sectionOf(name, values, advancedFields) === section,
        ),
      );
  const firstError = Object.values(form.errors)[0] ?? null;
  const problem = form.submitted ? firstError : null;
  const save = () => {
    if (!editable) return;
    void submit();
  };

  return (
    <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
      <UnsavedPageGuard changes={changes} onSave={save} />
      <PageTitle
        title={
          <div className="flex min-w-0 items-center gap-3">
            <span
              aria-hidden
              className="flex size-10 shrink-0 items-center justify-center rounded-md border bg-card"
            >
              <BlobProviderLogo type={values.type} size={20} />
            </span>
            <div className="min-w-0 flex-1">
              {editable ? (
                <TitleInput
                  ref={nameInput}
                  value={values.name}
                  onChange={(name) => set({ name })}
                  placeholder="Blob provider name"
                  invalid={!!form.errorFor("name")}
                />
              ) : (
                <h1 className="truncate text-2xl leading-8 font-medium text-strong">
                  {provider?.name}
                </h1>
              )}
            </div>
          </div>
        }
        error={form.errorFor("name")}
        chips={chips}
      />

      {provider && refusal && (
        <div className="pt-8">
          <Notice tone="info" title="You can view this blob provider">
            {refusal}.
          </Notice>
        </div>
      )}

      <fieldset
        disabled={!editable}
        className="m-0 min-w-0 border-0 p-0 pt-12 pb-16"
      >
        <SectionStack>
          {isNew && (
            <Section title="Provider">
              <ChoiceCards
                aria-label="Provider"
                options={BLOB_PROVIDER_TYPES.map((type) => ({
                  value: type,
                  title: BLOB_PROVIDER_TYPE_LABELS[type],
                  description: BLOB_PROVIDER_TYPE_HINTS[type],
                  icon: <BlobProviderLogo type={type} size={16} />,
                }))}
                value={values.type}
                onValueChange={(type) => form.setType(type as BlobProviderType)}
              />
            </Section>
          )}

          <Section title="Location">
            <Card className="space-y-4">
              {isS3 && (
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Bucket" {...field("bucket")}>
                    <Input {...text("bucket")} placeholder="my-bucket" />
                  </Field>
                  <Field label="Region" {...field("region")}>
                    <Input {...text("region")} placeholder="us-east-1" />
                  </Field>
                </div>
              )}
              {values.type === "gcs" && (
                <Field label="Bucket" {...field("bucket")}>
                  <Input {...text("bucket")} placeholder="my-bucket" />
                </Field>
              )}
              {isAzure && (
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Storage account" {...field("accountName")}>
                    <Input
                      {...text("accountName")}
                      placeholder="finopsexports"
                    />
                  </Field>
                  <Field label="Container" {...field("container")}>
                    <Input {...text("container")} placeholder="cost-exports" />
                  </Field>
                </div>
              )}
              {isFilesystem && (
                <Field
                  label="Folder"
                  optional
                  hint={`Inside this organization's own directory on the volume mounted at ${FILESYSTEM_BLOB_PROVIDER_VOLUME} in every web and worker pod.`}
                  {...field("keyPrefix")}
                >
                  <Input {...text("keyPrefix")} placeholder="archestra" />
                </Field>
              )}
            </Card>
          </Section>

          {!isFilesystem && (
            <Section title="Sign-in">
              <Card className="space-y-4">
                <Field
                  label="Authentication"
                  hint={
                    BLOB_PROVIDER_AUTH_HINTS[values.type][values.authMethod]
                  }
                >
                  <Select
                    aria-label="Authentication"
                    options={Object.entries(
                      BLOB_PROVIDER_AUTH_LABELS[values.type],
                    ).map(([value, label]) => ({ value, label }))}
                    value={values.authMethod}
                    onValueChange={(authMethod) => set({ authMethod })}
                    disabled={!editable}
                  />
                </Field>
                {assumeRole && (
                  <Field label="Role ARN" {...field("roleArn")}>
                    <Input
                      {...text("roleArn")}
                      placeholder="arn:aws:iam::123456789012:role/archestra-exports"
                    />
                  </Field>
                )}
                {s3Keys && (
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="Access key ID" {...field("accessKeyId")}>
                      <Input {...text("accessKeyId")} />
                    </Field>
                    <Field
                      label="Secret access key"
                      hint={secretHint}
                      {...field("secretAccessKey")}
                    >
                      <Input secret {...text("secretAccessKey")} />
                    </Field>
                  </div>
                )}
                {values.type === "gcs" &&
                  values.authMethod === "service_account_key" && (
                    <Field
                      label="Service account key (JSON)"
                      hint={secretHint}
                      {...field("serviceAccountKey")}
                    >
                      <Textarea
                        secret
                        {...text("serviceAccountKey")}
                        rows={4}
                        className="font-mono text-xs"
                        placeholder='{"type": "service_account", "client_email": "…", "private_key": "…"}'
                      />
                    </Field>
                  )}
                {isAzure && values.authMethod === "service_principal" && (
                  <>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="Tenant ID" {...field("tenantId")}>
                        <Input
                          {...text("tenantId")}
                          placeholder="00000000-0000-0000-0000-000000000000"
                        />
                      </Field>
                      <Field label="Client ID" {...field("clientId")}>
                        <Input
                          {...text("clientId")}
                          placeholder="00000000-0000-0000-0000-000000000000"
                        />
                      </Field>
                    </div>
                    <Field
                      label="Client secret"
                      hint={secretHint}
                      {...field("clientSecret")}
                    >
                      <Input secret {...text("clientSecret")} />
                    </Field>
                  </>
                )}
                {isAzure && values.authMethod === "account_key" && (
                  <Field
                    label="Account key"
                    hint={secretHint}
                    {...field("accountKey")}
                  >
                    <Input secret {...text("accountKey")} />
                  </Field>
                )}
                {isAzure && values.authMethod === "sas_token" && (
                  <Field
                    label="SAS token"
                    hint={`Container-scoped, with create, write and delete permissions. ${secretHint}`}
                    {...field("sasToken")}
                  >
                    <Input
                      secret
                      {...text("sasToken")}
                      placeholder="sv=…&sig=…"
                    />
                  </Field>
                )}
              </Card>
            </Section>
          )}

          {!isFilesystem && (
            <Section
              title="Advanced"
              action="Set a key prefix or custom endpoint"
              open={advancedOpen}
              onOpen={() => setAdvancedOpened(true)}
            >
              <Card className="space-y-4">
                <Field
                  label="Key prefix"
                  optional
                  hint="Every object is written under this prefix."
                  {...field("keyPrefix")}
                >
                  <Input {...text("keyPrefix")} placeholder="archestra" />
                </Field>
                {(isS3 || isAzure) && (
                  <Field
                    label="Custom endpoint"
                    optional
                    hint={
                      isS3
                        ? "Only for S3-compatible stores such as MinIO, Cloudflare R2 or Ceph."
                        : "Only for sovereign clouds or Azurite. Defaults to https://<account>.blob.core.windows.net."
                    }
                    {...field("endpoint")}
                  >
                    <Input
                      {...text("endpoint")}
                      placeholder={
                        isS3
                          ? "https://s3.example.com"
                          : "https://finopsexports.blob.core.usgovcloudapi.net"
                      }
                    />
                  </Field>
                )}
                {isS3 && (
                  <Switch
                    label="Path-style addressing (most S3-compatible stores need it)"
                    checked={values.forcePathStyle}
                    onCheckedChange={(checked) =>
                      set({ forcePathStyle: checked })
                    }
                  />
                )}
                {assumeRole && (
                  <>
                    <Field
                      label="External ID"
                      optional
                      hint="When the role's trust policy requires one."
                      {...field("externalId")}
                    >
                      <Input {...text("externalId")} />
                    </Field>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field
                        label="Source access key ID"
                        optional
                        {...field("accessKeyId")}
                      >
                        <Input {...text("accessKeyId")} />
                      </Field>
                      <Field
                        label="Source secret access key"
                        optional
                        hint={
                          keepsStored
                            ? "Stored. Leave empty to keep it."
                            : "Empty uses the server's own AWS identity."
                        }
                        {...field("secretAccessKey")}
                      >
                        <Input secret {...text("secretAccessKey")} />
                      </Field>
                    </div>
                  </>
                )}
                {usesSessionToken && (
                  <Field
                    label="Session token"
                    optional
                    hint="For temporary credentials."
                    {...field("sessionToken")}
                  >
                    <Input secret {...text("sessionToken")} />
                  </Field>
                )}
              </Card>
            </Section>
          )}

          {failure && (
            <Notice
              tone="error"
              title={
                failure.connection ? "Connection test failed" : "Couldn't save"
              }
              action={
                failure.connection && (
                  <Button
                    type="button"
                    size="sm"
                    disabled={saving}
                    onClick={() => void submit(true)}
                  >
                    Save anyway
                  </Button>
                )
              }
            >
              <span className="break-words">{failure.message}</span>
            </Notice>
          )}
        </SectionStack>
      </fieldset>

      {editable &&
        (isNew ? (
          <SaveBar
            create={{
              label: "Add blob provider",
              cancelHref: BLOB_PROVIDERS_HREF,
            }}
            problem={problem}
            saving={saving}
            onSave={save}
          />
        ) : (
          <SaveBar
            changes={changes}
            problem={problem}
            saving={saving}
            onDiscard={form.discard}
            onSave={save}
          />
        ))}
    </div>
  );
}

/** Optional fields under Advanced (the source keys too, for an assumed role). */
const ADVANCED_FIELDS = [
  "keyPrefix",
  "endpoint",
  "forcePathStyle",
  "externalId",
  "sessionToken",
] as const satisfies (keyof BlobProviderFormValues)[];

const SECTION_ORDER = ["Name", "Location", "Sign-in", "Advanced"] as const;

/** The section of the page a field sits in, as the save bar names it. */
function sectionOf(
  name: keyof BlobProviderFormValues,
  values: BlobProviderFormValues,
  advancedFields: (keyof BlobProviderFormValues)[],
): (typeof SECTION_ORDER)[number] {
  if (name === "name") return "Name";
  if (name === "keyPrefix" && values.type === "filesystem") return "Location";
  if (advancedFields.includes(name)) return "Advanced";
  if (
    name === "bucket" ||
    name === "region" ||
    name === "accountName" ||
    name === "container" ||
    name === "type"
  )
    return "Location";
  return "Sign-in";
}

function providerUsesAdvanced(provider: BlobProvider | null): boolean {
  const config = provider?.config;
  if (!config || config.type === "filesystem") return false;
  if (config.keyPrefix) return true;
  switch (config.type) {
    case "s3":
      return (
        !!config.endpoint ||
        config.forcePathStyle ||
        !!config.externalId ||
        (config.authMethod === "assume_role" && !!provider?.hasCredentials)
      );
    case "azure_blob":
      return !!config.endpoint;
    default:
      return false;
  }
}
