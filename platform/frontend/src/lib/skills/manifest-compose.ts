/**
 * Pure SKILL.md manifest helpers that write: recompose a manifest from a
 * skill's structured fields, and set one frontmatter field in place. Reading
 * a manifest's frontmatter is in `manifest-read.ts`, which needs a YAML
 * parser; this module must not, because the app shell loads it on every page.
 *
 * The API stores a skill's frontmatter as columns and its body as `content`,
 * but takes a whole SKILL.md on write — so anything that writes a skill
 * (the editor, restoring a version) has to compose one first. The backend
 * parser (`skills/parser.ts`) stays authoritative for semantics.
 *
 * That makes the field list below a copy of the backend's, and the copy is only
 * half-checked: renaming a frontmatter column breaks the call sites, which
 * spread a skill into `composeManifest`, but *adding* one does not. A new
 * frontmatter field has to be added here too, or every save and every restore
 * silently drops it.
 */

export function composeManifest(skill: {
  name: string;
  description: string;
  license: string | null;
  compatibility: string | null;
  allowedTools: string | null;
  agentName: string | null;
  templated: boolean;
  metadata: Record<string, string>;
  content: string;
}): string {
  const lines = [
    "---",
    `name: ${yamlScalar(skill.name)}`,
    `description: ${yamlScalar(skill.description)}`,
  ];
  if (skill.license) lines.push(`license: ${yamlScalar(skill.license)}`);
  if (skill.compatibility) {
    lines.push(`compatibility: ${yamlScalar(skill.compatibility)}`);
  }
  if (skill.allowedTools) {
    lines.push(`allowed-tools: ${yamlScalar(skill.allowedTools)}`);
  }
  if (skill.agentName) lines.push(`agent: ${yamlScalar(skill.agentName)}`);
  if (skill.templated) lines.push("templated: true");
  const metadataEntries = Object.entries(skill.metadata ?? {});
  if (metadataEntries.length > 0) {
    lines.push("metadata:");
    for (const [key, value] of metadataEntries) {
      lines.push(`  ${yamlScalar(key)}: ${yamlScalar(value)}`);
    }
  }
  lines.push("---", "", skill.content);
  return lines.join("\n");
}

/**
 * Write one frontmatter scalar back into a raw manifest, in place.
 *
 * The skill form edits `name` and `description` as ordinary fields while the
 * manifest they live in stays editable right below them, so the write has to
 * be surgical: replace the value if the key is there, insert the key above
 * the closing fence if the frontmatter exists without it, and open a
 * frontmatter block if the manifest has none at all. Anything coarser
 * (recomposing from parsed fields) would drop the keys this module does not
 * know about, and reformat the body under the author's cursor.
 *
 * The whole value is replaced, and a value can run over several lines: a
 * block (`description: >-`) or a quoted text continued on indented lines.
 * Replacing only the key's own line would leave those lines behind, under a
 * value they no longer belong to.
 */
export function setManifestFrontmatterField({
  manifest,
  field,
  value,
}: {
  manifest: string;
  field: "name" | "description";
  value: string;
}): string {
  const line = `${field}: ${yamlScalar(value)}`;
  const block = manifest.match(/^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---)/);
  if (!block) return `---\n${line}\n---\n\n${manifest}`;

  const [whole, open, frontmatter, close] = block;
  const rest = manifest.slice(whole.length);
  const lines = frontmatter.split("\n");
  const at = lines.findIndex((entry) => entry.startsWith(`${field}:`));
  if (at < 0) return `${open}${frontmatter}\n${line}${close}${rest}`;

  // The value's last line: the last indented line before the next key. Blank
  // lines inside a block belong to it; those after it do not.
  let last = at;
  for (let index = at + 1; index < lines.length; index++) {
    if (/^[ \t]+\S/.test(lines[index])) last = index;
    else if (lines[index].trim() !== "") break;
  }
  const carriageReturn = lines[last].endsWith("\r") ? "\r" : "";
  lines.splice(at, last - at + 1, `${line}${carriageReturn}`);
  return `${open}${lines.join("\n")}${close}${rest}`;
}

function yamlScalar(value: string): string {
  return JSON.stringify(value);
}
