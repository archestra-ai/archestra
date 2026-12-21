"use client";

import { CONNECTOR_TYPE_LABELS, type ConnectorType } from "@archestra/shared";
import { Link2, Plus, Search } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { ConnectorTypeIcon } from "@/app/knowledge/knowledge-bases/_parts/connector-icons";
import { CreateConnectorDialog } from "@/app/knowledge/knowledge-bases/_parts/create-connector-dialog";
import { Button } from "@/components/kit/button";
import { Checkbox } from "@/components/kit/checkbox";
import { ChoiceCard, ChoiceGrid } from "@/components/kit/choice-card";
import { Dialog } from "@/components/kit/dialog";
import { Input } from "@/components/kit/field";
import {
  useAssignConnectorToKnowledgeBases,
  useConnectors,
} from "@/lib/knowledge/connector.query";

/**
 * Adds connectors to one knowledge base: reuse ones that already exist, or
 * create a new one. Creating swaps this dialog for the create dialog, never
 * one on top of the other; its Back returns here.
 */
export function AddConnectorDialog({
  knowledgeBaseId,
  assignedConnectorIds,
  open,
  onOpenChange,
}: {
  knowledgeBaseId: string;
  assignedConnectorIds: ReadonlySet<string>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [step, setStep] = useState<"choose" | "reuse" | "create">("choose");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState("");
  const [tried, setTried] = useState(false);
  const { data: allConnectors } = useConnectors({ enabled: open });
  const assign = useAssignConnectorToKnowledgeBases();

  const unassigned = (allConnectors ?? []).filter(
    (connector) => !assignedConnectorIds.has(connector.id),
  );
  const term = search.trim().toLowerCase();
  const matching = term
    ? unassigned.filter(
        (connector) =>
          connector.name.toLowerCase().includes(term) ||
          connector.description?.toLowerCase().includes(term) ||
          connector.connectorType.toLowerCase().includes(term),
      )
    : unassigned;

  const reset = () => {
    setStep("choose");
    setSelectedIds(new Set());
    setSearch("");
    setTried(false);
  };
  const close = () => {
    reset();
    onOpenChange(false);
  };
  const toggle = (id: string, on: boolean) =>
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const handleAssign = async () => {
    setTried(true);
    if (selectedIds.size === 0) return;
    const results = await Promise.allSettled(
      [...selectedIds].map((connectorId) =>
        assign.mutateAsync({
          connectorId,
          knowledgeBaseIds: [knowledgeBaseId],
        }),
      ),
    );
    const failed = results.filter((r) => r.status === "rejected").length;
    if (failed > 0) {
      toast.error(
        failed === selectedIds.size
          ? "Couldn't add the connectors"
          : `Couldn't add ${failed} of the connectors`,
      );
    }
    close();
  };

  const missing = tried && selectedIds.size === 0;

  return (
    <>
      <Dialog
        open={open && step !== "create"}
        onOpenChange={(next) => {
          if (!next) close();
        }}
        size={step === "reuse" ? "lg" : "md"}
        fixedHeight={step === "reuse"}
        title={step === "choose" ? "Add connector" : "Choose connectors"}
        description={
          step === "choose"
            ? "Reuse a connector you already have, or set up a new one."
            : "They start feeding this knowledge base on their next sync."
        }
        footer={
          step === "reuse" ? (
            <>
              <Button type="button" onClick={reset}>
                Back
              </Button>
              <Button
                type="button"
                variant="primary"
                disabled={assign.isPending}
                onClick={() => void handleAssign()}
              >
                {assign.isPending
                  ? "Adding…"
                  : selectedIds.size > 0
                    ? `Add ${selectedIds.size}`
                    : "Add"}
              </Button>
            </>
          ) : undefined
        }
      >
        {step === "choose" ? (
          <ChoiceGrid>
            <ChoiceCard
              icon={<Link2 />}
              title="Reuse a connector"
              description={
                allConnectors === undefined
                  ? "Loading…"
                  : unassigned.length === 0
                    ? "Every connector is on it already"
                    : `${unassigned.length} available`
              }
              disabled={unassigned.length === 0}
              onClick={() => setStep("reuse")}
            />
            <ChoiceCard
              icon={<Plus />}
              title="Create a connector"
              description="Connect a new source"
              onClick={() => setStep("create")}
            />
          </ChoiceGrid>
        ) : (
          <div className="flex min-h-0 flex-col gap-3">
            <Input
              aria-label="Search connectors"
              placeholder="Search connectors"
              prefix={<Search className="size-4" />}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            {missing && (
              <p role="alert" className="text-xs text-danger">
                Pick at least one connector.
              </p>
            )}
            {matching.length === 0 ? (
              <p className="py-8 text-center text-sm text-muted-foreground">
                No connectors match this search.
              </p>
            ) : (
              <ul className="flex flex-col">
                {matching.map((connector) => (
                  <li key={connector.id} className="border-b last:border-b-0">
                    <label
                      htmlFor={`add-connector-${connector.id}`}
                      className="flex min-h-11 cursor-pointer items-center gap-3 py-2"
                    >
                      <Checkbox
                        id={`add-connector-${connector.id}`}
                        checked={selectedIds.has(connector.id)}
                        onCheckedChange={(on) =>
                          toggle(connector.id, on === true)
                        }
                      />
                      <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted">
                        <ConnectorTypeIcon
                          type={connector.connectorType}
                          className="size-4"
                        />
                      </span>
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-medium text-strong">
                          {connector.name}
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {CONNECTOR_TYPE_LABELS[
                            connector.connectorType as ConnectorType
                          ] ?? connector.connectorType}
                        </span>
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </Dialog>

      <CreateConnectorDialog
        knowledgeBaseId={knowledgeBaseId}
        open={open && step === "create"}
        onBack={() => setStep("choose")}
        onOpenChange={(next) => {
          if (!next) close();
        }}
      />
    </>
  );
}
