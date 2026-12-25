"use client";

import {
  type archestraApiTypes,
  isSpecCompliantSkillDescription,
  isSpecCompliantSkillName,
} from "@archestra/shared";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
import {
  SkillSelectionEditor,
  type SkillSelectionItem,
} from "@/components/skill-selection-editor";
import { useExternalMcpSkills } from "@/lib/skills/skill.query";

type McpSkillSelection = NonNullable<
  archestraApiTypes.UpdateAgentSkillsData["body"]["mcpSkills"]
>[number];
type ExternalMcpSkill = NonNullable<
  ReturnType<typeof useExternalMcpSkills>["data"]
>[number];
type AssignedMcpSkill =
  archestraApiTypes.GetAgentSkillsResponses["200"]["mcpSkills"][number];

/**
 * One string per selected upstream skill: the installation serving it plus
 * the upstream's URI of its `SKILL.md`. Two installations of the same MCP
 * server list the same skill, so neither half alone identifies a selection.
 */
export function mcpSkillKey(skill: McpSkillSelection): string {
  return JSON.stringify([skill.mcpServerId, skill.uri]);
}

export function mcpSkillFromKey(key: string): McpSkillSelection {
  const [mcpServerId, uri] = JSON.parse(key) as [string, string];
  return { mcpServerId, uri };
}

/**
 * Picks the skills that connected MCP servers publish for this gateway to
 * republish. Always an explicit pick, whatever the gateway's skill mode: "All
 * skills" covers the skill library only.
 *
 * Candidates are the upstream skills the signed-in user can see in the
 * gateway's environment, merged with what is already selected so a selection
 * the upstream stopped listing stays visible and removable. Whether the user
 * may publish a connection's skills is decided by the API on save.
 */
export function GatewayMcpSkillsEditor({
  selectedKeys,
  onSelectionChange,
  storedSkills,
  environmentId,
}: {
  selectedKeys: string[];
  onSelectionChange: (keys: string[]) => void;
  storedSkills: AssignedMcpSkill[];
  environmentId: string | null;
}) {
  const { data: candidates = [], isFetching } = useExternalMcpSkills({
    // Null is the Default environment, which the API names `default`;
    // omitting it would list every environment's installations.
    environmentId: environmentId ?? "default",
  });

  const items = new Map<string, SkillSelectionItem>();
  for (const skill of storedSkills) {
    items.set(mcpSkillKey(skill), storedItem(skill));
  }
  for (const skill of candidates) {
    const key = mcpSkillKey(skill);
    // A stored selection keeps the API's verdict on whether it is served.
    if (items.has(key)) continue;
    items.set(key, {
      id: key,
      name: skill.name,
      description: skill.description,
      searchText: skill.serverName,
      badge: skill.serverName,
      removeLabel: `Remove ${skill.name} (${skill.serverName})`,
      ...unpublishable(skill),
      icon: (
        <McpCatalogIcon
          icon={skill.icon}
          catalogId={skill.catalogId}
          size={14}
          className="shrink-0"
        />
      ),
    });
  }

  return (
    <SkillSelectionEditor
      items={[...items.values()]}
      selectedIds={selectedKeys}
      onSelectionChange={onSelectionChange}
      isSearching={isFetching && candidates.length === 0}
      placeholder="Search MCP server skills..."
      emptyMessage="No connected MCP server publishes skills."
      testId="gateway-mcp-skills-editor"
    />
  );
}

function storedItem(skill: AssignedMcpSkill): SkillSelectionItem {
  const name = skill.name ?? nameFromSkillUri(skill.uri);
  const serverName = skill.serverName ?? "Removed connection";
  return {
    id: mcpSkillKey(skill),
    name,
    description: skill.description ?? undefined,
    searchText: serverName,
    badge: serverName,
    removeLabel: `Remove ${name} (${serverName})`,
    // Shown on the chip's details: why a saved selection is not served.
    disabledReason: skill.published
      ? undefined
      : "Not served: the server stopped listing it, or its connection isn't available here. It returns once the server lists it again.",
    icon: (
      <McpCatalogIcon
        icon={null}
        catalogId={skill.catalogId ?? undefined}
        size={14}
        className="shrink-0"
      />
    ),
  };
}

/**
 * Greys out a candidate MCP hosts would refuse, with the reason, instead of
 * letting the save fail. The listing checks the UI can make; the API's
 * check on save stays the authority (it also checks the resource layout).
 */
function unpublishable(
  skill: Pick<ExternalMcpSkill, "name" | "description">,
): Pick<SkillSelectionItem, "disabled" | "disabledReason"> {
  if (!isSpecCompliantSkillName(skill.name)) {
    return {
      disabled: true,
      disabledReason:
        "Name breaks the Agent Skills naming rules (lowercase letters, digits, single hyphens), so MCP hosts would refuse it",
    };
  }
  if (
    skill.description != null &&
    !isSpecCompliantSkillDescription(skill.description)
  ) {
    return {
      disabled: true,
      disabledReason:
        "Description is outside the Agent Skills limits, so MCP hosts would refuse it",
    };
  }
  return {};
}

/**
 * A readable name for a saved skill the upstream no longer lists, so its
 * listed name is unknown: the folder its `SKILL.md` sits in
 * (`skill://acme/refunds/SKILL.md` → `refunds`), or the URI itself.
 */
function nameFromSkillUri(uri: string): string {
  const folder = uri
    .replace(/\/SKILL\.md$/, "")
    .split("/")
    .pop();
  if (!folder || folder === uri) return uri;
  try {
    return decodeURIComponent(folder);
  } catch {
    return folder;
  }
}
