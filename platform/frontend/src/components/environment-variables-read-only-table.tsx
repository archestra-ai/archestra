"use client";

import { Check, Trash2 } from "lucide-react";
import type {
  FieldArrayWithId,
  FieldPath,
  FieldValues,
  UseFormWatch,
} from "react-hook-form";
import type { FieldScopeValue } from "@/components/field-scope-select";
import { RuntimeCredentialIcon } from "@/components/runtime-credential-icon";
import { Button } from "@/components/ui/button";

interface EnvironmentVariablesReadOnlyTableProps<
  TFieldValues extends FieldValues,
> {
  form: { watch: UseFormWatch<TFieldValues> };
  // oxlint-disable-next-line typescript/no-explicit-any -- field arrays require generic any
  fields: FieldArrayWithId<TFieldValues, any, "id">[];
  rowIndexes: number[];
  fieldNamePrefix: string;

  secretKeysWithStoredValue?: Set<string>;
  credentialLabels?: Record<string, string>;
  credentialStatus?: CredentialStatus;
  showType?: boolean;
  keyLabel?: string;
  removeAriaLabel?: string;
  onEdit: (index: number) => void;
  onDelete: (index: number) => void;
  /** Opens a credential row to connect its missing organization value. */
  onConnect?: (index: number) => void;
}

/**
 * Per credential: whether the organization's value is there (undefined when
 * each person connects their own), and whether this reader may add it.
 */
export type CredentialStatus = Record<
  string,
  { connected?: boolean; canConnect?: boolean }
>;

export interface EnvironmentVariableTableRow {
  id: string;
  key: string;
  type: string;
  required: boolean;
  scope: FieldScopeValue;
  value?: string;
  description?: string;
  hasStoredSecret?: boolean;
  credentialId?: string;
}

interface EnvironmentVariablesTableProps {
  credentialSources?: Record<string, { icon?: string | null; label?: string }>;
  rows: EnvironmentVariableTableRow[];

  credentialLabels?: Record<string, string>;
  credentialStatus?: CredentialStatus;
  showType?: boolean;
  keyLabel?: string;
  promptedValueLabel?: string;
  removeAriaLabel?: string;
  onEdit: (index: number) => void;
  onDelete: (index: number) => void;
  onConnect?: (index: number) => void;
}

const TYPE_LABEL: Record<string, string> = {
  plain_text: "Plain text",
  secret: "Secret",
  boolean: "Boolean",
  number: "Number",
};

const GRID_WITH_TYPE =
  "grid grid-cols-[1.4fr_0.8fr_0.6fr_2fr_2.5fr_auto] gap-3 px-4";
const GRID_WITHOUT_TYPE =
  "grid grid-cols-[1.4fr_0.6fr_2fr_2.5fr_auto] gap-3 px-4";

export function EnvironmentVariablesReadOnlyTable<
  TFieldValues extends FieldValues,
>({
  form,
  fields,
  rowIndexes,
  fieldNamePrefix,

  secretKeysWithStoredValue,
  credentialLabels,
  credentialStatus,
  showType = true,
  keyLabel = "Key",
  removeAriaLabel = "Remove variable",
  onEdit,
  onDelete,
  onConnect,
}: EnvironmentVariablesReadOnlyTableProps<TFieldValues>) {
  const rows = rowIndexes.map((index) => {
    const field = fields[index];
    const key = form.watch(
      `${fieldNamePrefix}.${index}.key` as FieldPath<TFieldValues>,
    ) as string | undefined;
    const type = (form.watch(
      `${fieldNamePrefix}.${index}.type` as FieldPath<TFieldValues>,
    ) ?? "plain_text") as string;
    const required = Boolean(
      form.watch(
        `${fieldNamePrefix}.${index}.required` as FieldPath<TFieldValues>,
      ),
    );
    const promptOnInstallation = Boolean(
      form.watch(
        `${fieldNamePrefix}.${index}.promptOnInstallation` as FieldPath<TFieldValues>,
      ),
    );
    const value = form.watch(
      `${fieldNamePrefix}.${index}.value` as FieldPath<TFieldValues>,
    ) as string | undefined;
    const description = form.watch(
      `${fieldNamePrefix}.${index}.description` as FieldPath<TFieldValues>,
    ) as string | undefined;

    return {
      credentialId: form.watch(
        `${fieldNamePrefix}.${index}.credentialId` as FieldPath<TFieldValues>,
      ) as string | undefined,
      id: field.id,
      key: key ?? "",
      type,
      required,
      scope:
        form.watch(
          `${fieldNamePrefix}.${index}.credentialScope` as FieldPath<TFieldValues>,
        ) === "personal" || promptOnInstallation
          ? "installation"
          : "static",
      value,
      description,
      hasStoredSecret:
        type === "secret" &&
        !!key &&
        secretKeysWithStoredValue?.has(key) === true,
    } satisfies EnvironmentVariableTableRow;
  });

  return (
    <EnvironmentVariablesTable
      rows={rows}
      credentialLabels={credentialLabels}
      credentialStatus={credentialStatus}
      showType={showType}
      keyLabel={keyLabel}
      removeAriaLabel={removeAriaLabel}
      onEdit={(rowIndex) => onEdit(rowIndexes[rowIndex])}
      onDelete={(rowIndex) => onDelete(rowIndexes[rowIndex])}
      onConnect={onConnect && ((rowIndex) => onConnect(rowIndexes[rowIndex]))}
    />
  );
}

export function EnvironmentVariablesTable({
  credentialSources,
  rows,

  credentialLabels,
  credentialStatus,
  showType = true,
  keyLabel = "Key",
  promptedValueLabel = "per-installation",
  removeAriaLabel = "Remove variable",
  onEdit,
  onDelete,
  onConnect,
}: EnvironmentVariablesTableProps) {
  const gridClass = showType ? GRID_WITH_TYPE : GRID_WITHOUT_TYPE;
  return (
    <div>
      <div
        className={`${gridClass} border-b py-2.5 text-xs font-medium text-foreground`}
      >
        <div>{keyLabel}</div>
        {showType && <div>Type</div>}
        <div>Required</div>
        <div>Value</div>
        <div>Description</div>
        <div className="w-9" />
      </div>
      {rows.map((row, index) => (
        <div
          key={row.id}
          // oxlint-disable-next-line archestra/use-semantic-elements -- row contains a nested delete <button>, so <button> wrapper is invalid HTML
          role="button"
          tabIndex={0}
          onClick={() => onEdit(index)}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              onEdit(index);
            }
          }}
          className={`${gridClass} group items-center border-b py-3 text-xs last:border-b-0 cursor-pointer hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}
        >
          <div className="min-w-0 truncate font-mono">
            {row.key || (
              <span className="text-muted-foreground italic">unnamed</span>
            )}
            {row.credentialId && (
              <div className="truncate font-sans text-[11px] text-muted-foreground">
                {credentialLabels?.[row.credentialId] ?? row.credentialId}
              </div>
            )}
          </div>
          {showType && (
            <div className="text-muted-foreground">
              {TYPE_LABEL[row.type] ?? row.type}
            </div>
          )}
          <div>
            {row.required ? (
              <Check className="h-3.5 w-3.5 text-foreground" />
            ) : (
              <span className="text-muted-foreground">—</span>
            )}
          </div>
          <div className="min-w-0 truncate">
            {row.credentialId ? (
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <RuntimeCredentialIcon
                  icon={credentialSources?.[row.credentialId]?.icon ?? null}
                  className="size-3.5"
                  size={14}
                />
                <CredentialValueLabel
                  label={
                    credentialSources?.[row.credentialId]?.label ??
                    (row.scope === "installation"
                      ? "Personal credential"
                      : "Organization credential")
                  }
                  status={
                    row.scope === "static"
                      ? credentialStatus?.[row.credentialId]
                      : undefined
                  }
                  onConnect={onConnect && (() => onConnect(index))}
                />
              </span>
            ) : (
              <ValueCell
                scope={row.scope}
                type={row.type}
                value={row.value}
                hasStoredSecret={row.hasStoredSecret === true}
                promptedValueLabel={promptedValueLabel}
              />
            )}
          </div>
          <div className="min-w-0 line-clamp-2 text-muted-foreground">
            {row.description || <span className="italic">no description</span>}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="opacity-60 group-hover:opacity-100"
            onClick={(event) => {
              event.stopPropagation();
              onDelete(index);
            }}
            aria-label={removeAriaLabel}
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      ))}
    </div>
  );
}

/**
 * A credential row's value: its source, or that the organization's value is
 * missing, with Connect for a reader who may add it.
 */
function CredentialValueLabel({
  label,
  status,
  onConnect,
}: {
  label: string;
  status?: { connected?: boolean; canConnect?: boolean };
  onConnect?: () => void;
}) {
  if (status?.connected !== false) return <span>{label}</span>;
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="text-amber-700 dark:text-amber-400">
        Not connected yet
      </span>
      {status.canConnect && onConnect && (
        <Button
          type="button"
          variant="link"
          size="sm"
          className="h-auto p-0 text-xs"
          onClick={(event) => {
            event.stopPropagation();
            onConnect();
          }}
        >
          Connect
        </Button>
      )}
    </span>
  );
}

function ValueCell({
  scope,
  type,
  value,
  hasStoredSecret,

  promptedValueLabel,
}: {
  scope: FieldScopeValue;
  type: string;
  value: string | undefined;
  hasStoredSecret: boolean;

  promptedValueLabel: string;
}) {
  if (scope === "installation") {
    return <span className="text-muted-foreground">{promptedValueLabel}</span>;
  }

  if (type === "secret") {
    return (
      <span className="font-mono">
        {value || hasStoredSecret ? (
          <span>••••••••</span>
        ) : (
          <span className="text-muted-foreground italic">not set</span>
        )}
      </span>
    );
  }

  if (type === "boolean") {
    return (
      <span className="font-mono">{value === "true" ? "true" : "false"}</span>
    );
  }

  if (!value) {
    return <span className="text-muted-foreground italic">not set</span>;
  }
  return <span className="truncate font-mono">&quot;{value}&quot;</span>;
}
