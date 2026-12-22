"use client";

import { PluginSourceGlyph } from "@/app/plugins/_parts/plugin-source-icon";
import { SkillSourceGlyph } from "@/app/skills/_parts/skill-source-glyph";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
import type { ListedSkill } from "./skill-list-model";

/**
 * A row's mark, bare, for the table's 28px icon tile: the skill's own icon or
 * its source (the app logo, a repository owner), the MCP server's logo, or the
 * plugin's mark. Sized down so a 24px glyph sits inside the tile.
 */
export function ListedSkillGlyph({
  item,
  appIconLogo,
}: {
  item: ListedSkill;
  appIconLogo: string;
}) {
  return (
    <span
      aria-hidden
      className="flex size-4 items-center justify-center overflow-hidden rounded-sm [&_img]:size-4! [&_svg]:size-3.5! [&>*]:size-4!"
    >
      {item.source === "external_mcp" ? (
        <McpCatalogIcon
          icon={item.skill.icon}
          catalogId={item.skill.catalogId}
          size={16}
        />
      ) : item.source === "plugin" ? (
        <PluginSourceGlyph plugin={item.skill} />
      ) : (
        <SkillSourceGlyph skill={item.skill} appIconLogo={appIconLogo} />
      )}
    </span>
  );
}
