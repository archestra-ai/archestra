"use client";

import { MCP_CATALOG_CLONE_QUERY_PARAM } from "@archestra/shared";
import {
  Cable,
  Copy,
  MessageSquare,
  MoreHorizontal,
  PackageX,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  CatalogItemDetails,
  type CatalogItemFrameParts,
} from "@/app/mcp/registry/[id]/page.client";
import {
  TestConnectionStep,
  ToolsAndGuardrailsStep,
} from "@/app/mcp/registry/_parts/catalog-setup-wizard";
import { EditCatalogContent } from "@/app/mcp/registry/_parts/edit-catalog-dialog";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { EmptyCard } from "@/components/kit/empty-card";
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
} from "@/components/kit/page-header";
import { RecordStepper } from "@/components/kit/record-stepper";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import Link from "@/components/link";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
import { useInternalMcpCatalogItem } from "@/lib/mcp/mcp-registry.query";
import { useParams, useRouter } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { useRegistryNeighbours } from "../_parts/list-order";
import { REGISTRY_HREF } from "../_parts/registry-links";

/**
 * The old sections inside are laid out for the old pages' 1024px column, so
 * this page keeps that width until they are redesigned.
 */
const WIDE_COLUMN_CLASS = cn(PAGE_COLUMN_CLASS, "max-w-[66rem]");

/**
 * /next: one MCP server. The bar, title, tabs and actions are the kit; what
 * each tab shows (connection, installations, access, logs, inspector, shell,
 * usage, YAML) is the server page's own sections until they are redesigned.
 */
export default function NextMcpServerPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { data, isPending } = useInternalMcpCatalogItem(id);
  // An app's backing entry is never listed in the registry.
  const item = data && data.serverType !== "app" ? data : undefined;
  // The refetch after a delete lands before the list opens: wait instead of
  // flashing "not found".
  const [leaving, setLeaving] = useState(false);
  // While its dialog follows the pull request that deletes a deleted
  // server's Guardrails rules, the page keeps showing the server: the dialog
  // is on it.
  const [deletionFollowed, setDeletionFollowed] = useState(false);
  const lastItem = useRef(item);
  if (item) lastItem.current = item;
  const shownItem = item ?? (deletionFollowed ? lastItem.current : undefined);

  if (shownItem && !leaving) {
    return (
      <CatalogItemDetails
        key={shownItem.id}
        item={shownItem}
        onDeleted={() => {
          setLeaving(true);
          router.push(REGISTRY_HREF);
        }}
        onDeletionFollowed={(followed) => {
          setDeletionFollowed(followed);
          // The registry is where Done leads: loaded meanwhile, it opens at once.
          if (followed) router.prefetch(REGISTRY_HREF);
        }}
        frame={(parts) => <ServerFrame parts={parts} />}
      />
    );
  }
  return (
    <>
      <PageBar back={{ label: "MCP Registry", href: REGISTRY_HREF }} />
      <div className={cn(WIDE_COLUMN_CLASS, "pt-8")}>
        {isPending || leaving ? (
          <div className="flex flex-col gap-4" aria-busy>
            <Skeleton className="h-10 w-1/2" />
            <Skeleton className="h-32 w-full" />
          </div>
        ) : (
          <EmptyCard
            icon={PackageX}
            title="Server not found"
            description="This MCP server is not in the registry. It may have been removed."
          />
        )}
      </div>
    </>
  );
}

function ServerFrame({ parts }: { parts: CatalogItemFrameParts }) {
  const { item } = parts;
  const neighbours = useRegistryNeighbours(item.id);
  const overview = parts.activeTab === "overview";
  const editable = !!parts.edit && !parts.edit.lockedReason;

  // ===== The settings form reports up; the page's bar saves it =====
  const [revision, setRevision] = useState(0);
  const [form, setForm] = useState<FormState | null>(null);
  const submit = useRef<(() => Promise<void>) | null>(null);
  const reset = useRef<(() => void) | null>(null);
  const [tried, setTried] = useState(false);
  const changes = form?.isDirty ? ["Settings"] : [];
  const problem =
    form?.isDirty && form.hasBlockingErrors
      ? "Fix the settings marked below."
      : null;
  const save = () => {
    setTried(true);
    if (problem || form?.isSaving) return;
    void submit.current?.();
  };
  const discard = () => {
    reset.current?.();
    setRevision((value) => value + 1);
    setTried(false);
  };

  // Old links to the edit page land here, on Settings.
  useEffect(() => {
    if (window.location.hash !== "#settings") return;
    document.getElementById("settings")?.scrollIntoView({ block: "start" });
  }, []);
  const cloneHref = `${REGISTRY_HREF}/new?${MCP_CATALOG_CLONE_QUERY_PARAM}=${encodeURIComponent(item.id)}`;
  const hasMenu =
    parts.connectClient ||
    !!parts.rulesHref ||
    !!parts.restartPods ||
    parts.clone ||
    !!parts.remove;
  return (
    <>
      <PageBar
        back={{ label: "MCP Registry", href: REGISTRY_HREF }}
        tabs={{
          "aria-label": "MCP server",
          value: parts.activeTab,
          items: parts.tabs.map((tab) => ({
            value: tab.id,
            label: tab.label,
            count: tab.count,
            href: tab.href,
          })),
        }}
        actions={
          <>
            {neighbours && <RecordStepper {...neighbours} />}
            {parts.chat && (
              <Button
                type="button"
                variant="secondary"
                disabled={parts.chat.busy}
                onClick={parts.chat.start}
              >
                <MessageSquare />
                <span className="max-sm:sr-only">
                  {parts.chat.busy ? "Creating…" : "Chat"}
                </span>
              </Button>
            )}
            {hasMenu && (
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
                <MenuContent align="end" className="w-64">
                  {parts.connectClient && (
                    <MenuItem icon={<Cable />} asChild>
                      <Link href="/connection">Connect a client</Link>
                    </MenuItem>
                  )}
                  {parts.rulesHref && (
                    <MenuItem icon={<ShieldCheck />} asChild>
                      <Link href={parts.rulesHref}>Edit Guardrails</Link>
                    </MenuItem>
                  )}
                  {parts.restartPods && (
                    <MenuItem
                      icon={<RefreshCw />}
                      reason={parts.restartPods.pending ? "Restarting…" : null}
                      onSelect={parts.restartPods.run}
                    >
                      Restart pods with a fresh image
                    </MenuItem>
                  )}
                  {parts.clone && (
                    <MenuItem icon={<Copy />} asChild>
                      <Link href={cloneHref}>Clone</Link>
                    </MenuItem>
                  )}
                  {parts.remove && (
                    <>
                      <MenuSeparator />
                      <MenuItem
                        destructive
                        icon={<Trash2 />}
                        reason={parts.remove.lockedReason}
                        onSelect={parts.remove.request}
                      >
                        Delete
                      </MenuItem>
                    </>
                  )}
                </MenuContent>
              </Menu>
            )}
          </>
        }
      />
      <div className={cn(WIDE_COLUMN_CLASS, "pt-8 pb-16")}>
        <PageTitle
          icon={
            <McpCatalogIcon icon={item.icon} catalogId={item.id} size={24} />
          }
          title={
            <h1 className="truncate text-2xl leading-8 font-medium text-strong">
              {item.name}
            </h1>
          }
          description={
            parts.activeTab === "overview" && parts.description
              ? parts.description
              : undefined
          }
          chips={
            parts.isBeta || parts.status ? (
              <>
                {parts.isBeta && <Chip>Beta</Chip>}
                {parts.status && (
                  <span className="inline-flex items-center text-sm text-muted-foreground">
                    {parts.status}
                  </span>
                )}
              </>
            ) : undefined
          }
        />
        <div className="pt-8">{parts.body}</div>
        {overview && parts.edit && (
          <div className="pt-12">
            <SectionStack>
              <div id="settings" className="scroll-mt-24">
                <Section title="Settings">
                  {parts.edit.lockedReason ? (
                    <Notice tone="info" title="View only">
                      {parts.edit.lockedReason.replace(/\.?$/, ".")}
                    </Notice>
                  ) : (
                    <Card>
                      <EditCatalogContent
                        key={`${item.id}:${revision}`}
                        item={item}
                        onClose={() => {}}
                        keepOpenOnSave
                        submitRef={submit}
                        onSaved={() => {
                          setTried(false);
                          toast.success("Server saved");
                        }}
                        footer={(state) => (
                          <FormStateBridge
                            state={state}
                            onChange={setForm}
                            onReset={(fn) => {
                              reset.current = fn;
                            }}
                          />
                        )}
                      />
                    </Card>
                  )}
                </Section>
              </div>
              {editable && (
                <Section title="Test connection">
                  <TestConnectionStep item={item} />
                </Section>
              )}
              {editable && (
                <Section title="Tools and guardrails">
                  <ToolsAndGuardrailsStep item={item} />
                </Section>
              )}
            </SectionStack>
          </div>
        )}
        {overview && editable && (
          <>
            <UnsavedPageGuard changes={changes} onSave={save} />
            <SaveBar
              changes={changes}
              problem={tried ? problem : null}
              saving={form?.isSaving}
              onDiscard={discard}
              onSave={save}
            />
          </>
        )}
      </div>
    </>
  );
}

type FormState = {
  isDirty: boolean;
  isSaving: boolean;
  hasBlockingErrors: boolean;
};

/** Renders nothing; hands the server form's state to the page's bar. */
function FormStateBridge({
  state,
  onChange,
  onReset,
}: {
  state: FormState & { onReset: () => void };
  onChange: (state: FormState) => void;
  onReset: (reset: () => void) => void;
}) {
  const { isDirty, isSaving, hasBlockingErrors } = state;
  const latest = useRef({ onChange, onReset, reset: state.onReset });
  latest.current = { onChange, onReset, reset: state.onReset };
  useEffect(() => {
    latest.current.onChange({ isDirty, isSaving, hasBlockingErrors });
    latest.current.onReset(latest.current.reset);
  }, [isDirty, isSaving, hasBlockingErrors]);
  return null;
}
