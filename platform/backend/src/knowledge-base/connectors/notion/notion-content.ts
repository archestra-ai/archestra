import type { BlockObjectResponse } from "@notionhq/client/build/src/api-endpoints/blocks";
import type {
  PageObjectResponse,
  RichTextItemResponse,
} from "@notionhq/client/build/src/api-endpoints/common";

/**
 * Pure Markdown rendering for Notion blocks and page properties. The
 * connector walks the block tree and hands each block here; tables are the
 * one block whose content lives in its children, so the connector renders
 * those with `renderTableRows` once it has fetched the rows.
 */

const NOTION_WEB_BASE = "https://www.notion.so";

/** Blocks whose children are indented beneath them, as nested list content. */
export const INDENTED_CHILDREN_BLOCK_TYPES: ReadonlySet<string> = new Set([
  "bulleted_list_item",
  "numbered_list_item",
  "to_do",
  "toggle",
]);

/**
 * Layout-only containers: their children are fetched without using up a
 * nesting level, so a page split into columns indexes as deep as one without.
 */
export const CONTAINER_BLOCK_TYPES: ReadonlySet<string> = new Set([
  "column_list",
  "column",
  "synced_block",
]);

type PageProperty = PageObjectResponse["properties"][string];

/**
 * Plain text with links kept as Markdown: linked text and page mentions
 * become `[text](href)`. Adjacent items that share one link (Notion splits a
 * link whose words carry different formatting) are merged into one link.
 */
function renderRichText(
  items: ReadonlyArray<RichTextItemResponse> | undefined,
): string {
  if (!items?.length) return "";

  const runs: { text: string; href: string | null }[] = [];
  for (const item of items) {
    const href = item.href ? absoluteNotionUrl(item.href) : null;
    const last = runs[runs.length - 1];
    if (last && last.href === href) {
      last.text += item.plain_text;
    } else {
      runs.push({ text: item.plain_text, href });
    }
  }

  return runs
    .map(({ text, href }) => {
      if (!href || !text.trim()) return text;
      if (text.trim() === href) return href;
      return `[${text}](${href})`;
    })
    .join("");
}

/**
 * The Markdown for one block, without its children.
 * Returns "" for a block that holds no text (an empty paragraph, a layout
 * container) and null for a block the connector cannot convert, which the
 * caller counts on the sync run.
 */
export function renderBlock(
  block: BlockObjectResponse,
  options: { listNumber: number },
): string | null {
  switch (block.type) {
    case "paragraph":
      return renderRichText(block.paragraph.rich_text);
    case "heading_1":
      return prefixed("# ", renderRichText(block.heading_1.rich_text));
    case "heading_2":
      return prefixed("## ", renderRichText(block.heading_2.rich_text));
    case "heading_3":
      return prefixed("### ", renderRichText(block.heading_3.rich_text));
    case "bulleted_list_item":
      return prefixed("- ", renderRichText(block.bulleted_list_item.rich_text));
    case "numbered_list_item":
      return prefixed(
        `${options.listNumber}. `,
        renderRichText(block.numbered_list_item.rich_text),
      );
    case "to_do":
      return prefixed(
        block.to_do.checked ? "- [x] " : "- [ ] ",
        renderRichText(block.to_do.rich_text),
      );
    case "toggle":
      return renderRichText(block.toggle.rich_text);
    case "quote":
      return prefixed("> ", renderRichText(block.quote.rich_text));
    case "callout":
      return renderRichText(block.callout.rich_text);
    case "template":
      return renderRichText(block.template.rich_text);
    case "code": {
      const text = renderPlainText(block.code.rich_text);
      if (!text.trim()) return "";
      const language =
        !block.code.language || block.code.language === "plain text"
          ? ""
          : block.code.language;
      return `\`\`\`${language}\n${text}\n\`\`\``;
    }
    case "equation":
      return block.equation.expression.trim()
        ? `$$${block.equation.expression}$$`
        : "";
    case "divider":
      return "---";
    case "bookmark":
      return renderLink("Bookmark", block.bookmark.url, block.bookmark.caption);
    case "embed":
      return renderLink("Embed", block.embed.url, block.embed.caption);
    case "link_preview":
      return renderLink("Link preview", block.link_preview.url, []);
    case "image":
      return renderMedia("Image", block.image);
    case "video":
      return renderMedia("Video", block.video);
    case "audio":
      return renderMedia("Audio", block.audio);
    case "file":
      return renderMedia("File", block.file);
    case "pdf":
      return renderMedia("PDF", block.pdf);
    case "child_page":
      return prefixed("Subpage: ", block.child_page.title.trim());
    case "child_database":
      return prefixed("Database: ", block.child_database.title.trim());
    case "link_to_page": {
      const target = block.link_to_page;
      if (target.type === "page_id") {
        return `Link to page: ${notionPageUrl(target.page_id)}`;
      }
      if (target.type === "database_id") {
        return `Link to database: ${notionPageUrl(target.database_id)}`;
      }
      return "";
    }
    // Layout and navigation blocks hold no text of their own.
    case "column_list":
    case "column":
    case "synced_block":
    case "table_of_contents":
    case "breadcrumb":
    // Rows are rendered with their table (renderTableRows).
    case "table":
    case "table_row":
      return "";
    default:
      return null;
  }
}

/**
 * A Notion table as a Markdown table. Markdown needs a header row, so the
 * first row is the header whether or not the Notion table marks one.
 */
export function renderTableRows(
  rows: ReadonlyArray<ReadonlyArray<ReadonlyArray<RichTextItemResponse>>>,
  tableWidth: number,
): string {
  if (rows.length === 0) return "";
  const width = Math.max(tableWidth, ...rows.map((cells) => cells.length));
  const toLine = (cells: string[]) => `| ${cells.join(" | ")} |`;
  const lines = rows.map((cells) =>
    toLine(Array.from({ length: width }, (_, i) => escapeTableCell(cells[i]))),
  );
  lines.splice(1, 0, toLine(Array.from({ length: width }, () => "---")));
  return lines.join("\n");
}

/**
 * Every property of a page except its title, as `Name: value` lines. Empty
 * values are left out. Relations are left out too: Notion returns only the
 * related page IDs, never their titles.
 */
export function renderPageProperties(
  properties: PageObjectResponse["properties"],
): string {
  const lines: string[] = [];
  for (const [name, property] of Object.entries(properties)) {
    if (property.type === "title") continue;
    const value = formatPropertyValue(property);
    if (value?.trim()) lines.push(`${name}: ${value}`);
  }
  return lines.join("\n");
}

/** Indent every line of nested content by two spaces. */
export function indent(text: string): string {
  return text
    .split("\n")
    .map((line) => (line ? `  ${line}` : line))
    .join("\n");
}

// ===== Internal helpers =====

function prefixed(prefix: string, text: string): string {
  return text.trim() ? `${prefix}${text}` : "";
}

function renderPlainText(
  items: ReadonlyArray<RichTextItemResponse> | undefined,
): string {
  return (items ?? []).map((item) => item.plain_text).join("");
}

function renderLink(
  label: string,
  url: string,
  caption: ReadonlyArray<RichTextItemResponse>,
): string {
  if (!url) return "";
  const captionText = renderPlainText(caption).trim();
  return captionText
    ? `${label}: [${captionText}](${url})`
    : `${label}: ${url}`;
}

type MediaContent = {
  caption?: ReadonlyArray<RichTextItemResponse>;
  name?: string;
} & (
  | { type: "external"; external: { url: string } }
  | { type: "file"; file: { url: string } }
  | { type: "file_upload" }
);

/**
 * A media block's caption, its file name and, for an external file, its URL.
 * The URL of a file hosted by Notion is a signed link that expires within an
 * hour, so it is left out: it would change the document on every sync.
 */
function renderMedia(label: string, media: MediaContent): string {
  const caption = renderPlainText(media.caption).trim();
  const name = media.name?.trim() ?? "";
  const text = [name, caption].filter(Boolean).join(" — ");
  if (media.type === "external" && media.external.url) {
    return `${label}: [${text || media.external.url}](${media.external.url})`;
  }
  return text ? `${label}: ${text}` : "";
}

function escapeTableCell(
  cell: ReadonlyArray<RichTextItemResponse> | undefined,
): string {
  return renderRichText(cell)
    .replace(/\|/g, "\\|")
    .replace(/\s*\n\s*/g, " ")
    .trim();
}

function formatPropertyValue(property: PageProperty): string | null {
  switch (property.type) {
    case "rich_text":
      return renderRichText(property.rich_text);
    case "number":
      return property.number === null ? null : String(property.number);
    case "select":
      return property.select?.name ?? null;
    case "status":
      return property.status?.name ?? null;
    case "multi_select":
      return property.multi_select.map((option) => option.name).join(", ");
    case "date":
      return formatDate(property.date);
    case "people":
      return joinNames(property.people);
    case "files":
      return property.files
        .map((file) =>
          file.type === "external"
            ? `[${file.name}](${file.external.url})`
            : file.name,
        )
        .join(", ");
    case "checkbox":
      return property.checkbox ? "Yes" : "No";
    case "url":
      return property.url;
    case "email":
      return property.email;
    case "phone_number":
      return property.phone_number;
    case "formula":
      return formatFormula(property.formula);
    case "rollup":
      return formatRollup(property.rollup);
    case "created_time":
      return property.created_time;
    case "last_edited_time":
      return property.last_edited_time;
    case "created_by":
      return joinNames([property.created_by]);
    case "last_edited_by":
      return joinNames([property.last_edited_by]);
    case "unique_id":
      return property.unique_id.number === null
        ? null
        : property.unique_id.prefix
          ? `${property.unique_id.prefix}-${property.unique_id.number}`
          : String(property.unique_id.number);
    case "verification":
      return property.verification?.state ?? null;
    default:
      return null;
  }
}

function formatDate(
  date: { start: string; end: string | null } | null | undefined,
): string | null {
  if (!date?.start) return null;
  return date.end ? `${date.start} → ${date.end}` : date.start;
}

function joinNames(users: ReadonlyArray<object>): string {
  return users
    .map((user) => ("name" in user ? (user.name as string | null) : null))
    .filter((name): name is string => !!name)
    .join(", ");
}

function formatFormula(
  formula: Extract<PageProperty, { type: "formula" }>["formula"],
): string | null {
  switch (formula.type) {
    case "string":
      return formula.string;
    case "number":
      return formula.number === null ? null : String(formula.number);
    case "boolean":
      return formula.boolean === null ? null : formula.boolean ? "Yes" : "No";
    case "date":
      return formatDate(formula.date);
    default:
      return null;
  }
}

function formatRollup(
  rollup: Extract<PageProperty, { type: "rollup" }>["rollup"],
): string | null {
  switch (rollup.type) {
    case "number":
      return rollup.number === null ? null : String(rollup.number);
    case "date":
      return formatDate(rollup.date);
    case "array":
      return rollup.array
        .map((item) => formatPropertyValue(item as PageProperty))
        .filter((value): value is string => !!value?.trim())
        .join(", ");
    default:
      return null;
  }
}

/** Notion writes links to its own pages as paths such as `/0f3c…`. */
function absoluteNotionUrl(href: string): string {
  return href.startsWith("/") ? `${NOTION_WEB_BASE}${href}` : href;
}

function notionPageUrl(id: string): string {
  return `${NOTION_WEB_BASE}/${id.replace(/-/g, "")}`;
}
