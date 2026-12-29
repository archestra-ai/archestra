"use client";

import {
  AGENT_CATALOG_IDS,
  AGENT_CATALOG_NAMES,
  type AgentCatalogId,
  type archestraApiTypes,
  CUSTOM_IMAGE_RUNTIME_ID,
  isIntegrationHidden,
} from "@archestra/shared";
import {
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { arrayMove, sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { useEffect, useMemo, useState } from "react";
import {
  getAgentCatalogTemplates,
  useAgentCatalogImages,
} from "@/components/agent-pages/agent-catalog";
import type { TemplateDraft } from "@/components/settings/runtime-template-dialogs";
import { RUNTIME_EDIT_PARAM } from "@/lib/agent-runtime-settings-link";
import { runtimeTemplatePosition } from "@/lib/agent-runtime-template-order";
import {
  useRuntimeTemplateCatalog,
  useRuntimeTemplateSettings,
  useSaveRuntimeTemplateSettings,
} from "@/lib/agent-runtime-templates.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useDialogUrlParam } from "@/lib/hooks/use-dialog-url-param";
import { useSearchParams } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";

export type RuntimeTemplateSaveBody =
  archestraApiTypes.SaveRuntimeTemplateSettingsData["body"];
type SaveBody = RuntimeTemplateSaveBody;

/** One runtime of the list: a maintained one, or the organization's own. */
export type RuntimeTemplateRow = {
  id: string;
  name: string;
  description: string;
  image: string;
  icon: string | null;
  hidden: boolean;
  builtIn: boolean;
};
type Row = RuntimeTemplateRow;

/**
 * The runtimes people can pick when creating an agent, as one list to order,
 * remove from and add back to, and the editor that is open. Every change
 * saves at once; there is no draft. Shared by the old and the `/next`
 * Runtimes pages, which draw it differently.
 */
export function useRuntimeTemplates({
  disabled = false,
}: {
  disabled?: boolean;
} = {}) {
  const { data: canUpdate } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const {
    data: organization,
    isError: organizationError,
    refetch: reloadOrganization,
  } = useOrganization(true, { fresh: true });
  const summaries = useRuntimeTemplateCatalog();
  const settings = useRuntimeTemplateSettings(canUpdate === true);
  const save = useSaveRuntimeTemplateSettings();
  const images = useAgentCatalogImages();
  const appName = useAppName();
  const builtIns = getAgentCatalogTemplates(images, appName);
  // The change being saved, shown at once and dropped when the save
  // settles: a success replaces it with the saved settings, a failure puts
  // the list back as it was.
  const [pending, setPending] = useState<SaveBody | null>(null);
  const [editing, setEditing] = useState<TemplateDraft | "new" | null>(null);
  const [editingBuiltIn, setEditingBuiltIn] = useState<AgentCatalogId | null>(
    null,
  );
  const saved: SaveBody = {
    revision: settings.data?.revision ?? 0,
    templates: settings.data?.templates ?? [],
    builtIns: settings.data?.builtIns ?? {},
    popularAgentOverrides: settings.data
      ? settings.data.popularAgentOverrides
      : (organization?.popularAgentOverrides ?? null),
  };
  const state = pending ?? saved;
  const editable =
    canUpdate === true &&
    !disabled &&
    !!settings.data &&
    !!organization &&
    !save.isPending;
  const rows: Row[] = [
    ...AGENT_CATALOG_IDS.map((id) => ({
      id,
      name: AGENT_CATALOG_NAMES[id],
      description:
        builtIns.find((item) => item.id === id)?.summary ?? "Built-in runtime",
      image: images[id],
      icon: null,
      hidden: state.popularAgentOverrides?.[id]?.hidden ?? false,
      builtIn: true,
    })),
    ...(settings.data
      ? state.templates.map((item) => ({
          ...item,
          image: item.runtime.image,
          builtIn: false,
        }))
      : (summaries.data ?? []).map((item) => ({ ...item, builtIn: false }))),
  ].sort((a, b) => position(a.id) - position(b.id));
  const visibleRows = rows.filter((row) => !row.hidden);
  const removedRows = rows.filter((row) => row.hidden);
  // A link can name the runtime whose editor opens on load, as the badge
  // beside an agent's name does: a maintained runtime's id or a custom
  // runtime's. It opens once the list can be edited, and closing the editor
  // takes the name out of the URL.
  const linkedId = useSearchParams().get(RUNTIME_EDIT_PARAM);
  const linkedRow =
    editable && linkedId ? rows.find((row) => row.id === linkedId) : undefined;
  const linkedRowId = linkedRow?.id;
  const linked = useDialogUrlParam<{ id: string }>({
    paramName: RUNTIME_EDIT_PARAM,
    entityFromUrl: useMemo(
      () => (linkedRowId ? { id: linkedRowId } : null),
      [linkedRowId],
    ),
  });
  const openedByLink = linked.entity?.id;
  useEffect(() => {
    if (openedByLink) editRuntime(openedByLink);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- opened once per link, with the list as it is then
  }, [openedByLink]);
  const closeLinked = linked.close;
  const customImageHidden = isIntegrationHidden(
    state.popularAgentOverrides,
    CUSTOM_IMAGE_RUNTIME_ID,
  );
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  /** Every change to the list saves at once; there is no draft to keep. */
  function commit(next: SaveBody, onSaved?: () => void) {
    if (!editable) return;
    setPending(next);
    save.mutate(next, {
      onSuccess: onSaved,
      onSettled: () => setPending(null),
    });
  }
  function editRuntime(id: string) {
    if (AGENT_CATALOG_IDS.includes(id as AgentCatalogId)) {
      setEditingBuiltIn(id as AgentCatalogId);
      return;
    }
    setEditing(state.templates.find((item) => item.id === id) ?? null);
  }
  /** Closes the open editor, and forgets the link that opened it. */
  function closeEditor() {
    setEditing(null);
    setEditingBuiltIn(null);
    if (openedByLink) closeLinked();
  }
  function position(id: string) {
    return runtimeTemplatePosition(
      id,
      settings.data ? state.templates : (summaries.data ?? []),
      state.popularAgentOverrides,
    );
  }
  function reorder(ids: string[]) {
    commit(
      withRuntimeOrder(state, [...ids, ...removedRows.map((row) => row.id)]),
    );
  }

  function move(from: number, to: number) {
    if (to < 0 || to >= visibleRows.length || from < 0) return;
    reorder(
      arrayMove(
        visibleRows.map((item) => item.id),
        from,
        to,
      ),
    );
  }
  function onDragEnd({ active, over }: DragEndEvent) {
    if (over && active.id !== over.id)
      move(
        visibleRows.findIndex((item) => item.id === active.id),
        visibleRows.findIndex((item) => item.id === over.id),
      );
  }
  function setCustomImageAvailable(visible: boolean) {
    commit({
      ...state,
      popularAgentOverrides: {
        ...state.popularAgentOverrides,
        [CUSTOM_IMAGE_RUNTIME_ID]: { hidden: !visible },
      },
    });
  }
  function setAvailable(row: Row, visible: boolean) {
    const next = row.builtIn
      ? {
          ...state,
          popularAgentOverrides: {
            ...state.popularAgentOverrides,
            [row.id]: {
              ...state.popularAgentOverrides?.[row.id as AgentCatalogId],
              hidden: !visible,
            },
          },
        }
      : {
          ...state,
          templates: state.templates.map((item) =>
            item.id === row.id ? { ...item, hidden: !visible } : item,
          ),
        };
    commit(
      visible
        ? withRuntimeOrder(next, [
            ...visibleRows.map((item) => item.id),
            row.id,
            ...removedRows
              .filter((item) => item.id !== row.id)
              .map((item) => item.id),
          ])
        : next,
    );
  }

  return {
    canUpdate,
    editable,
    loadFailed: organizationError || settings.isError,
    loading: canUpdate === true && !settings.data,
    retry: () => {
      void settings.refetch();
      void reloadOrganization();
    },
    rows,
    visibleRows,
    removedRows,
    state,
    customImageHidden,
    sensors,
    onDragEnd,
    move,
    setAvailable,
    setCustomImageAvailable,
    editRuntime,
    createRuntime: () => setEditing("new"),
    images,
    // The open editors, for `RuntimeTemplateDialogs`.
    editing,
    editingBuiltIn,
    setEditing,
    closeEditor,
    commit,
    withRuntimeOrder,
    settings,
    isSaving: save.isPending,
  };
}

export function withRuntimeOrder(state: SaveBody, ids: string[]): SaveBody {
  const overrides = { ...state.popularAgentOverrides };
  ids.forEach((id, position) => {
    if (AGENT_CATALOG_IDS.includes(id as AgentCatalogId))
      overrides[id as AgentCatalogId] = {
        ...overrides[id as AgentCatalogId],
        position,
      };
  });
  return {
    ...state,
    popularAgentOverrides: overrides,
    templates: state.templates.map((item) => ({
      ...item,
      position: ids.indexOf(item.id),
    })),
  };
}
