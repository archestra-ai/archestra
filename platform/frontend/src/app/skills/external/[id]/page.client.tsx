"use client";

import { Radio } from "lucide-react";
import { useMemo } from "react";
import { DownloadFilesButton } from "@/components/file-workspace/download-files-button";
import Link from "@/components/link";
import { PageLayout } from "@/components/page-layout";
import { Badge } from "@/components/ui/badge";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useSearchParams } from "@/lib/navigation";
import { composeManifest } from "@/lib/skills/manifest-compose";
import { useExternalMcpSkill } from "@/lib/skills/skill.query";
import { SkillContentEditor } from "../../_parts/skill-content-editor";
import { skillArchiveFiles } from "../../_parts/skill-draft";
import {
  SkillBackLink,
  SkillLoadError,
  SkillNotFound,
  SkillPageLoading,
} from "../../_parts/skill-page-shell";

export function ExternalMcpSkillPage({ id }: { id: string }) {
  const appName = useAppName();
  const search = useSearchParams();
  const mcpServerId = search.get("mcpServerId");
  const {
    data: skill,
    isPending,
    isError,
    error,
    refetch,
  } = useExternalMcpSkill({ id, mcpServerId });
  const manifest = useMemo(
    () =>
      skill
        ? composeManifest({
            name: skill.name,
            description: skill.description,
            license: null,
            compatibility: null,
            allowedTools: null,
            agentName: null,
            templated: false,
            metadata: {},
            content: skill.content,
          })
        : "",
    [skill],
  );

  if (isPending) return <SkillPageLoading />;
  if (isError) {
    return <SkillLoadError error={error} onRetry={() => void refetch()} />;
  }
  if (!skill) return <SkillNotFound />;

  return (
    <PageLayout
      title={
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate">{skill.name}</span>
          <Badge variant="outline" className="gap-1">
            <Radio className="size-3" />
            Live
          </Badge>
        </div>
      }
      description={skill.description || "Skill served by an MCP server"}
      backLink={<SkillBackLink href="/skills" label="Skills" />}
      actionButton={
        <DownloadFilesButton
          name={skill.name}
          files={skillArchiveFiles({ manifest, files: skill.files })}
        />
      }
    >
      <InlineNotice variant="info" className="mb-4">
        <Radio />
        <InlineNoticeText>
          This skill is read live from{" "}
          <Link
            href={`/mcp/registry/${skill.catalogId}`}
            className="font-medium underline decoration-border underline-offset-4 hover:decoration-current"
          >
            {skill.serverName}
          </Link>
          . Its content is not copied or versioned in {appName}; reload this
          page to read the latest source bytes.
        </InlineNoticeText>
      </InlineNotice>
      <dl
        className="mb-4 grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2"
        data-testid="external-skill-facts"
      >
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">Version</dt>
          <dd className="mt-1 truncate font-mono text-xs">
            {skill.manifestDigest}
          </dd>
          <dd className="mt-1 text-xs text-muted-foreground">
            The digest of SKILL.md as read now. A session keeps the version it
            first loaded.
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">Required tools</dt>
          <dd className="mt-1 flex flex-wrap gap-1.5">
            {skill.requiredTools.length === 0 ? (
              <span className="text-muted-foreground">None</span>
            ) : (
              skill.requiredTools.map((tool) => (
                <Badge key={tool} variant="secondary" className="font-mono">
                  {tool}
                </Badge>
              ))
            )}
          </dd>
          <dd className="mt-1 text-xs text-muted-foreground">
            Only agents that can call every one of these tools on this server
            are offered the skill.
          </dd>
        </div>
      </dl>
      <SkillContentEditor
        manifest={manifest}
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
