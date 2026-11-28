"use client";

import { Puzzle } from "lucide-react";
import { DownloadFilesButton } from "@/components/file-workspace/download-files-button";
import Link from "@/components/link";
import { PageLayout } from "@/components/page-layout";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useSearchParams } from "@/lib/navigation";
import { usePluginSkill } from "@/lib/skills/skill.query";
import { SkillContentEditor } from "../../_parts/skill-content-editor";
import { skillArchiveFiles } from "../../_parts/skill-draft";
import {
  SkillBackLink,
  SkillLoadError,
  SkillNotFound,
  SkillPageLoading,
} from "../../_parts/skill-page-shell";

export function PluginSkillPage({ pluginId }: { pluginId: string }) {
  const search = useSearchParams();
  const skillPath = search.get("skillPath") ?? "";
  const { data: canOpenPlugin } = useHasPermissions(
    { plugin: ["read"] },
    pluginId,
  );
  const {
    data: skill,
    isPending,
    isError,
    error,
    refetch,
  } = usePluginSkill({ pluginId, skillPath });

  if (isPending) return <SkillPageLoading />;
  if (isError) {
    return <SkillLoadError error={error} onRetry={() => void refetch()} />;
  }
  if (!skill) return <SkillNotFound />;

  return (
    <PageLayout
      title={skill.name}
      description={skill.description}
      backLink={<SkillBackLink href="/skills" label="Skills" />}
      actionButton={
        <DownloadFilesButton
          name={skill.name}
          files={skillArchiveFiles(skill)}
        />
      }
    >
      <InlineNotice variant="info" className="mb-4">
        <Puzzle />
        <InlineNoticeText>
          <span>This skill comes from </span>
          {canOpenPlugin ? (
            <Link
              href={`/plugins/${skill.pluginId}`}
              className="font-medium underline decoration-border underline-offset-4 hover:decoration-current"
            >
              {skill.pluginName}
            </Link>
          ) : (
            <span className="font-medium">{skill.pluginName}</span>
          )}
          <span>
            , a plugin for {skill.clientType}. The plugin still owns these
            files.
          </span>
        </InlineNoticeText>
      </InlineNotice>
      <SkillContentEditor
        manifest={skill.manifest}
        files={skill.files}
        onManifestChange={() => undefined}
        onFilesChange={() => undefined}
        readOnly
        showDownload={false}
        className="h-[calc(100vh-20rem)] min-h-[32rem]"
      />
    </PageLayout>
  );
}
