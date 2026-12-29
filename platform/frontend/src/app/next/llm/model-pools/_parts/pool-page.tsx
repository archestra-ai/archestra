"use client";

import { Layers, MoreHorizontal, Pencil, Shuffle, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { useForm } from "react-hook-form";
import {
  type PoolFormValues,
  toFormValues,
  toPoolInput,
  usePoolOptions,
  usePoolProblem,
} from "@/app/llm/model-pools/_parts/pool-form";
import { Button } from "@/components/kit/button";
import { Card, EditCard } from "@/components/kit/card";
import { CHIP_TRIGGER_CLASS } from "@/components/kit/chip";
import { CopyButton } from "@/components/kit/copy-button";
import { ConfirmDialog } from "@/components/kit/dialog";
import { Disclosure } from "@/components/kit/disclosure";
import { HelpTip } from "@/components/kit/help-tip";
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
import { RecordStepper } from "@/components/kit/record-stepper";
import { CardRow, RowCard } from "@/components/kit/row-card";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { Select } from "@/components/kit/select";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import Link from "@/components/link";
import { LlmConnectSteps } from "@/components/llm-connect-steps";
import { useConnectionBaseUrl } from "@/components/virtual-key-connection-base-url";
import { getProxyBaseUrl } from "@/components/virtual-key-request-example";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useListNeighbours } from "@/lib/hooks/use-list-order";
import {
  type ModelPool,
  useCreateModelPool,
  useDeleteModelPool,
  useModelPools,
  useUpdateModelPool,
} from "@/lib/model-pools.query";
import { useRouter } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { FailoverFields } from "./failover-fields";
import { useMembersEditor } from "./members-editor";
import { POOL_LIST, POOLS_HREF, poolHref } from "./pool-links";
import {
  changedSections,
  failoverSummary,
  followRename,
  problemText,
  retryCount,
} from "./pool-logic";
import { PoolHealthChip } from "./pool-status";

const STRATEGIES = [
  {
    value: "weighted",
    label: "Splits by weight",
    description:
      "Splits traffic by weight and keeps a session on the same healthy member.",
  },
  {
    value: "least-tokens",
    label: "Picks the least-used member",
    description:
      "Chooses the member with the fewest completed tokens in this pool during the current minute. Requests in progress are not counted. Ties are random. Each request chooses again, without session affinity.",
  },
] as const;

/**
 * One page for a model pool, the same while it is created and once it
 * exists. The name is the title; members and failover are edited in place,
 * and one bar at the bottom saves them together.
 *
 * The form is seeded once: the pools refetch every few seconds for
 * cooldowns, and that must not wipe edits in progress. Cooldowns are read
 * from the live list instead.
 */
export function PoolPage({ pool }: { pool?: ModelPool }) {
  const isNew = !pool;
  const router = useRouter();
  const neighbours = useListNeighbours({
    list: POOL_LIST,
    id: pool?.id,
    href: poolHref,
  });
  const nameInput = useRef<HTMLInputElement>(null);
  // Rename moves focus to the name once the menu has closed.
  const renameRequested = useRef(false);

  const permission = useHasPermissions({ llmModel: ["update"] });
  const canEdit = permission.data === true;
  const disabled = !canEdit;

  // ===== The draft =====
  const [saved, setSaved] = useState(() => toFormValues(pool ?? null));
  const form = useForm<PoolFormValues>({ defaultValues: saved });
  const values = form.watch();
  const options = usePoolOptions();
  const problem = usePoolProblem(form, pool?.id ?? null);
  const { data: pools } = useModelPools({
    refetchInterval: 5_000,
    toastOnError: false,
  });
  const live = pools?.find((each) => each.id === pool?.id) ?? pool;
  const savedMembers = live?.members ?? [];
  // Set by the first Save or Create, so problems show only once asked.
  const [tried, setTried] = useState(false);
  const [failoverOpen, setFailoverOpen] = useState(false);
  // On the New page these only feed the leave guard; its bar is Create.
  const changes = changedSections(saved, values);
  const members = useMembersEditor({
    form,
    options,
    disabled,
    savedMembers,
  });

  const rename = (name: string) => {
    form.setValue(
      "members",
      followRename({
        members: form.getValues("members"),
        oldName: form.getValues("name"),
        newName: name,
        keyOf: (keyId) => {
          const key = options.keysById.get(keyId);
          return key
            ? {
                provider: key.provider,
                models: options.modelIdsByKey.get(keyId) ?? [],
              }
            : null;
        },
      }),
      { shouldDirty: true },
    );
    form.setValue("name", name, { shouldDirty: true });
  };

  const reset = () => {
    form.reset(saved);
    setTried(false);
    setFailoverOpen(false);
  };

  // ===== Save and create =====
  const createPool = useCreateModelPool();
  const updatePool = useUpdateModelPool();
  const saving = createPool.isPending || updatePool.isPending;

  // On a failed Save or Create, show the first problem where it is.
  const showProblem = () => {
    if (problem === "timing" || problem === "retries") setFailoverOpen(true);
    requestAnimationFrame(() =>
      document
        .querySelector("[data-field-error],[aria-invalid=true]")
        ?.scrollIntoView({ block: "center", behavior: "smooth" }),
    );
  };

  const handleSave = async () => {
    if (disabled) return;
    setTried(true);
    if (problem) return showProblem();
    const draft = form.getValues();
    const body = toPoolInput(draft);
    if (!pool) {
      const created = await createPool.mutateAsync(body).catch(() => null);
      if (created) router.replace(poolHref(created.id));
      return;
    }
    const updated = await updatePool
      .mutateAsync({ id: pool.id, body })
      .catch(() => null);
    if (!updated) return;
    // What was sent is now what is saved.
    const next: PoolFormValues = {
      ...draft,
      name: body.name,
      members: draft.members.map((member) => ({
        ...member,
        modelId: member.modelId.trim(),
      })),
    };
    setSaved(next);
    form.reset(next);
    setTried(false);
    setFailoverOpen(false);
  };

  // ===== Delete =====
  const deletePool = useDeleteModelPool();
  const [confirmDelete, setConfirmDelete] = useState(false);

  // ===== Render =====
  const nameError =
    problem === "taken"
      ? "This name already has a pool. Add the members there instead."
      : tried && problem === "name"
        ? "Name the model"
        : null;
  const usesPersonal = values.members.some(
    (member) => options.keysById.get(member.providerApiKeyId)?.userId,
  );
  const strategy = values.routingStrategy ?? "weighted";
  const cancelFailover = () => {
    form.setValue("streamTimeoutSeconds", saved.streamTimeoutSeconds);
    form.setValue("timeoutSeconds", saved.timeoutSeconds);
    form.setValue("cooldownSeconds", saved.cooldownSeconds);
    form.setValue("retrySettings", saved.retrySettings);
    form.setValue(
      "members",
      form.getValues("members").map((member) => ({
        ...member,
        retrySettings:
          saved.members.find(
            (each) =>
              each.providerApiKeyId === member.providerApiKeyId &&
              each.modelId === member.modelId,
          )?.retrySettings ?? null,
      })),
    );
    setFailoverOpen(false);
  };
  const failoverFields = (
    <FailoverFields
      form={form}
      options={options}
      disabled={disabled}
      savedMembers={savedMembers}
    />
  );

  return (
    <>
      <PageBar
        back={{ label: "Model Pools", href: POOLS_HREF }}
        actions={
          pool && (
            <>
              {neighbours && <RecordStepper {...neighbours} />}
              <Menu>
                <MenuTrigger asChild>
                  <Button
                    variant="ghost"
                    icon
                    type="button"
                    aria-label="More actions"
                  >
                    <MoreHorizontal />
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
                  {canEdit && (
                    <MenuItem
                      icon={<Pencil />}
                      onSelect={() => {
                        renameRequested.current = true;
                      }}
                    >
                      Rename
                    </MenuItem>
                  )}
                  <MenuItem asChild>
                    <Link href={`/llm/model-pools?edit=${pool.id}`}>
                      Open the current page
                    </Link>
                  </MenuItem>
                  {canEdit && (
                    <>
                      <MenuSeparator />
                      <MenuItem
                        destructive
                        icon={<Trash2 />}
                        onSelect={() => setConfirmDelete(true)}
                      >
                        Delete
                      </MenuItem>
                    </>
                  )}
                </MenuContent>
              </Menu>
            </>
          )
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <UnsavedPageGuard changes={changes} onSave={() => void handleSave()} />
        <PageTitle
          title={
            disabled ? (
              <h1 className="truncate font-mono text-2xl leading-8 font-medium text-strong">
                {values.name || "New model pool"}
              </h1>
            ) : (
              <TitleInput
                ref={nameInput}
                mono
                value={values.name}
                onChange={rename}
                placeholder="e.g. glm-5"
                invalid={!!nameError}
              />
            )
          }
          error={nameError}
          chips={
            <>
              {canEdit && options.modelNames.length > 0 && (
                <span className="inline-flex items-center gap-1">
                  <Select
                    aria-label="Choose a model name"
                    className={cn(CHIP_TRIGGER_CLASS, "w-auto")}
                    options={options.modelNames.map((name) => ({
                      value: name,
                      label: name,
                    }))}
                    value={values.name.trim() || null}
                    onValueChange={rename}
                    valueLabel={
                      <span className="flex items-center gap-1">
                        <Layers aria-hidden className="size-3.5" />
                        Choose a model name
                      </span>
                    }
                    searchable
                    searchPlaceholder="Search model names"
                  />
                  <HelpTip topic="Model name">
                    The model name clients ask for, e.g. in Claude Code or the
                    OpenAI SDK. Type any name in the title, or choose one your
                    providers list.
                  </HelpTip>
                </span>
              )}
              <Select
                aria-label="Selection strategy"
                className={cn(CHIP_TRIGGER_CLASS, "w-auto")}
                disabled={disabled}
                options={STRATEGIES.map((each) => ({ ...each }))}
                value={strategy}
                onValueChange={(value) =>
                  form.setValue(
                    "routingStrategy",
                    value as PoolFormValues["routingStrategy"],
                    { shouldDirty: true },
                  )
                }
                valueLabel={
                  <span className="flex items-center gap-1">
                    <Shuffle aria-hidden className="size-3.5" />
                    {STRATEGIES.find((each) => each.value === strategy)?.label}
                  </span>
                }
              />
              {live && <PoolHealthChip pool={live} />}
            </>
          }
        />

        {isNew && !canEdit && permission.isSuccess && (
          <Notice tone="info" className="mt-8">
            You can't create model pools. Ask an admin for access.
          </Notice>
        )}

        <div className="pt-12">
          <SectionStack>
            {live && <ConnectSection pool={live} />}

            <Section
              title="Members"
              aside={
                <>
                  <span className="text-sm text-muted-foreground">
                    {members.count} {members.count === 1 ? "member" : "members"}
                  </span>
                  <HelpTip topic="Members">
                    Order 1 is tried first. If every member in an order is
                    unavailable, the next order takes over. Weight splits an
                    order's traffic: 3 and 1 means 75% and 25%. Off keeps a
                    member but sends it no traffic.
                  </HelpTip>
                  <span className="ml-auto">{members.collapseAll}</span>
                </>
              }
              error={
                tried &&
                (problem === "members" ||
                  problem === "numbers" ||
                  problem === "repeated")
                  ? problemText(problem)
                  : null
              }
            >
              <div className="flex flex-col gap-3">
                {members.cards}
                {usesPersonal && (
                  <Notice tone="info" title="Personal connections stay private">
                    Only requests authenticated as their owner use these
                    members. Other callers use the pool's shared connections.
                  </Notice>
                )}
                {!members.canAdd && (
                  <Notice tone="warning" title="No provider connections yet">
                    Add a provider connection first, on{" "}
                    <Link
                      href="/next/llm/model-providers"
                      className="underline underline-offset-4"
                    >
                      Model Providers
                    </Link>
                    .
                  </Notice>
                )}
              </div>
            </Section>

            {disabled ? (
              <Section title="Failover">
                <Card>{failoverFields}</Card>
              </Section>
            ) : (
              <Section
                title="Failover"
                aside={
                  <span className="text-sm text-muted-foreground">
                    {retryCount(values.retrySettings)}
                  </span>
                }
                error={
                  tried && (problem === "timing" || problem === "retries")
                    ? problemText(problem)
                    : null
                }
                summary={<p>{failoverSummary(values)}</p>}
                onEdit={() => setFailoverOpen(true)}
                revealEdit={isNew}
                open={failoverOpen}
              >
                <EditCard onCancel={cancelFailover}>{failoverFields}</EditCard>
              </Section>
            )}
          </SectionStack>
        </div>

        {canEdit &&
          (isNew ? (
            <SaveBar
              create={{ label: "Create pool", cancelHref: POOLS_HREF }}
              problem={
                options.availableKeys.length === 0
                  ? "Add a provider connection first."
                  : tried
                    ? problemText(problem)
                    : null
              }
              saving={saving}
              onSave={() => void handleSave()}
            />
          ) : (
            <SaveBar
              changes={changes}
              problem={tried ? problemText(problem) : null}
              saving={saving}
              onDiscard={reset}
              onSave={() => void handleSave()}
            />
          ))}

        {pool && (
          <ConfirmDialog
            open={confirmDelete}
            onOpenChange={setConfirmDelete}
            title={`Delete "${pool.name}"?`}
            description="Requests for this name go back to the caller's own key."
            isPending={deletePool.isPending}
            onConfirm={async () => {
              const deleted = await deletePool
                .mutateAsync(pool.id)
                .catch(() => null);
              if (deleted === null) return;
              setConfirmDelete(false);
              router.push(POOLS_HREF);
            }}
          />
        )}
      </div>
    </>
  );
}

// ===== Connect =====

/**
 * How clients call the pool: by its name on the Unified Model API, with a
 * virtual key that can call it. The full steps open on request.
 */
function ConnectSection({ pool }: { pool: ModelPool }) {
  const connectionBaseUrl = useConnectionBaseUrl();
  const baseUrl = getProxyBaseUrl(connectionBaseUrl, { kind: "model-router" });
  const [guideOpen, setGuideOpen] = useState(false);
  return (
    <Section
      title="Connect"
      description={`Clients ask for ${pool.name} as the model on the Unified Model API, and the proxy tries its members in order.`}
    >
      <RowCard>
        <CardRow
          label="Base URL"
          mono
          value={baseUrl}
          actions={<CopyButton read={baseUrl} label="Copy base URL" />}
        />
        <CardRow
          label="Model"
          mono
          value={pool.name}
          actions={<CopyButton read={pool.name} label="Copy model name" />}
        />
        <Disclosure
          title="How to connect"
          open={guideOpen}
          onOpenChange={setGuideOpen}
        >
          {guideOpen && (
            <ol>
              <LlmConnectSteps
                firstNumber={1}
                baseUrl={connectionBaseUrl}
                selected="model-router"
                auth="standard"
                targetLabel="Unified Model API"
                pool={pool}
              />
            </ol>
          )}
        </Disclosure>
      </RowCard>
    </Section>
  );
}
