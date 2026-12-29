"use client";

import { Download, MoreHorizontal } from "lucide-react";
import type { ReactNode } from "react";
import { SkillContentEditor } from "@/app/skills/_parts/skill-content-editor";
import { useDownloadFiles } from "@/components/file-workspace/download-files-button";
import type { ArchiveFile } from "@/components/file-workspace/download-zip";
import { Button } from "@/components/kit/button";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import {
  PAGE_COLUMN_CLASS,
  PageBar,
  PageTitle,
} from "@/components/kit/page-header";
import { Section, SectionStack } from "@/components/kit/section";
import { cn } from "@/lib/utils/tailwind";
import { SKILLS_LIST_HREF } from "./skill-list-model";

type SkillFiles = Parameters<typeof SkillContentEditor>[0]["files"];

/**
 * A skill someone else owns, a plugin or an MCP server: its name, where it
 * comes from, and its content to read and download.
 */
export function ReadOnlySkillPage({
  name,
  description,
  chips,
  notice,
  manifest,
  files,
  archive,
}: {
  name: string;
  description: string | null;
  chips: ReactNode;
  notice: ReactNode;
  manifest: string;
  files: SkillFiles;
  archive: ArchiveFile[];
}) {
  const download = useDownloadFiles({ name, files: archive });
  return (
    <>
      <PageBar
        back={{ label: "Skills", href: SKILLS_LIST_HREF }}
        actions={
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
            <MenuContent align="end">
              <MenuItem
                icon={<Download />}
                disabled={download.pending || download.empty}
                onSelect={download.download}
              >
                Download .zip
              </MenuItem>
            </MenuContent>
          </Menu>
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <PageTitle title={name} chips={chips} />
        <div className="pt-12">
          <SectionStack>
            {notice}
            <Section title="Description">
              <p
                className={cn(
                  "text-sm whitespace-pre-wrap",
                  description ? "text-foreground" : "text-muted-foreground",
                )}
              >
                {description || "No description"}
              </p>
            </Section>
            <Section title="Instructions and files">
              <SkillContentEditor
                manifest={manifest}
                files={files}
                onManifestChange={() => undefined}
                onFilesChange={() => undefined}
                readOnly
                showDownload={false}
                className="h-[calc(100dvh-16rem)] min-h-[28rem] max-h-[48rem]"
              />
            </Section>
          </SectionStack>
        </div>
      </div>
    </>
  );
}
