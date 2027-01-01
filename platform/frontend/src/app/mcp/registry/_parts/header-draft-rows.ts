import type { UseFormReturn } from "react-hook-form";
import type { HeaderDraft } from "@/components/header-dialog";
import type { McpCatalogFormValues } from "./mcp-catalog-form.types";

export function readHeaderRowAsDraft(
  form: UseFormReturn<McpCatalogFormValues>,
  index: number,
): HeaderDraft {
  const row = form.getValues(`additionalHeaders.${index}`);
  const promptOnInstallation = Boolean(row?.promptOnInstallation);
  return {
    headerName: row?.headerName ?? "",
    scope: promptOnInstallation ? "installation" : "static",
    required: Boolean(row?.required),
    value: row?.value ?? "",
    description: row?.description ?? "",
    includeBearerPrefix: Boolean(row?.includeBearerPrefix),
    sensitive: Boolean(row?.sensitive),
  };
}

export function readOtherHeaderNames(
  form: UseFormReturn<McpCatalogFormValues>,
  length: number,
  excludeIndex: number | null,
): string[] {
  const out: string[] = [];
  for (let i = 0; i < length; i++) {
    if (i === excludeIndex) continue;
    const name = form.getValues(`additionalHeaders.${i}.headerName`);
    if (name?.trim()) out.push(name.trim());
  }
  return out;
}

export function headerDraftToRow(draft: HeaderDraft) {
  return {
    fieldName: undefined,
    headerName: draft.headerName,
    promptOnInstallation: draft.scope === "installation",
    required: draft.scope === "installation" ? draft.required : false,
    value: draft.scope === "static" ? draft.value : "",
    description: draft.description,
    includeBearerPrefix: draft.includeBearerPrefix,
    // Static fields can't be sensitive (server rejects the combination);
    // force false even if the draft somehow carries it (defense in depth).
    sensitive: draft.scope === "static" ? false : draft.sensitive,
  };
}

export function applyHeaderDraftToRow(
  form: UseFormReturn<McpCatalogFormValues>,
  index: number,
  draft: HeaderDraft,
) {
  const set = (name: string, value: unknown) =>
    form.setValue(
      // oxlint-disable-next-line typescript/no-explicit-any -- dynamic field path
      `additionalHeaders.${index}.${name}` as any,
      value,
      { shouldDirty: true },
    );
  set("headerName", draft.headerName);
  set("promptOnInstallation", draft.scope === "installation");
  set("required", draft.scope === "installation" ? draft.required : false);
  set("value", draft.scope === "static" ? draft.value : "");
  set("description", draft.description);
  set("includeBearerPrefix", draft.includeBearerPrefix);
  set("sensitive", draft.scope === "static" ? false : draft.sensitive);
}
