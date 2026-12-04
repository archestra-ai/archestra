import { useState } from "react";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import Link from "@/components/link";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  type EnvironmentWithAssignedCount,
  useDeleteEnvironment,
  useEnvironmentDependents,
  useEnvironments,
} from "@/lib/environment.query";
import { useDefaultEnvironment } from "@/lib/organization.query";

export function DeleteEnvironmentDialog({
  target,
  onClose,
}: {
  target: EnvironmentWithAssignedCount;
  onClose: () => void;
}) {
  const deleteMutation = useDeleteEnvironment();
  const {
    data: dependents,
    isPending,
    isError,
    isFetching,
  } = useEnvironmentDependents(target.id);
  const { data: environmentList } = useEnvironments();
  const defaultEnvironment = useDefaultEnvironment();
  const [targetEnvironmentId, setTargetEnvironmentId] = useState("");
  const inUse = (dependents?.length ?? 0) > 0;
  const cannotReassign = dependents?.some((item) => !item.canReassign) ?? false;

  return (
    <DeleteConfirmDialog
      open
      onOpenChange={(open) => !deleteMutation.isPending && !open && onClose()}
      title={`Delete ${target.name}?`}
      description={
        <div className="space-y-4 text-sm">
          {isPending ? (
            <p>Loading catalog items…</p>
          ) : isError ? (
            <p>
              Could not load catalog items. Close this dialog and try again.
            </p>
          ) : inUse ? (
            <>
              <p>
                Move these catalog items to another environment before deleting{" "}
                <span className="font-medium">{target.name}</span>. Installed
                servers may restart.
              </p>
              <ul
                className="max-h-60 space-y-2 overflow-y-auto"
                aria-label="Catalog items using this environment"
              >
                {dependents?.map((item, index) => (
                  <li key={item.id ?? `hidden-${index}`}>
                    {item.id ? (
                      <Link
                        className="underline"
                        href={`/mcp/registry?search=${encodeURIComponent(item.name)}`}
                      >
                        {item.name}
                      </Link>
                    ) : (
                      <span>{item.name}</span>
                    )}
                  </li>
                ))}
              </ul>
              {cannotReassign ? (
                <p>
                  You need permission to update and move every catalog item
                  before deleting this environment.
                </p>
              ) : (
                <div className="space-y-2">
                  <Label htmlFor="delete-environment-target">
                    Move catalog items to
                  </Label>
                  <Select
                    value={targetEnvironmentId}
                    onValueChange={setTargetEnvironmentId}
                    disabled={deleteMutation.isPending}
                  >
                    <SelectTrigger id="delete-environment-target">
                      <SelectValue placeholder="Choose an environment" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="default">
                        {defaultEnvironment.name}
                      </SelectItem>
                      {environmentList?.environments
                        .filter(
                          (environment) =>
                            environment.id !== target.id &&
                            environment.deployKinds.includes("mcpRegistry"),
                        )
                        .map((environment) => (
                          <SelectItem
                            key={environment.id}
                            value={environment.id}
                          >
                            {environment.name}
                          </SelectItem>
                        ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
            </>
          ) : (
            <p>
              This removes the{" "}
              <span className="font-medium">{target.name}</span> environment.
              This cannot be undone.
            </p>
          )}
          {deleteMutation.isError && (
            <p>
              The environment was not deleted. Review the remaining catalog
              items and try again.
            </p>
          )}
        </div>
      }
      isPending={deleteMutation.isPending}
      confirmDisabled={
        isPending ||
        isError ||
        isFetching ||
        (inUse && (cannotReassign || !targetEnvironmentId))
      }
      confirmLabel={inUse ? "Move and delete" : "Delete"}
      pendingLabel={inUse ? "Moving and deleting…" : "Deleting…"}
      onConfirm={() =>
        deleteMutation.mutate(
          {
            id: target.id,
            ...(inUse ? { targetEnvironmentId } : {}),
          },
          { onSuccess: () => onClose() },
        )
      }
    />
  );
}
