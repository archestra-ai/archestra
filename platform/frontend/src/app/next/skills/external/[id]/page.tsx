"use client";

import { Radio, Wrench } from "lucide-react";
import { useMemo } from "react";
import { skillArchiveFiles } from "@/app/skills/_parts/skill-draft";
import { Chip } from "@/components/kit/chip";
import { Notice } from "@/components/kit/notice";
import Link from "@/components/link";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useParams, useSearchParams } from "@/lib/navigation";
import { composeManifest } from "@/lib/skills/manifest-compose";
import { useExternalMcpSkill } from "@/lib/skills/skill.query";
import { ReadOnlySkillPage } from "../../_parts/read-only-skill-page";
import {
  SkillLoadError,
  SkillNotFound,
  SkillPageLoading,
} from "../../_parts/skill-page-states";

/** /next/skills/external/[id]?mcpServerId=: a skill an MCP server serves. */
export default function NextExternalMcpSkillPage() {
  const { id } = useParams<{ id: string }>();
  const mcpServerId = useSearchParams().get("mcpServerId");
  const appName = useAppName();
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
    <ReadOnlySkillPage
      name={skill.name}
      description={skill.description}
      chips={
        <>
          <Chip icon={<Radio aria-hidden />}>Live</Chip>
          <Chip>{skill.serverName} MCP</Chip>
          {/* The digest of SKILL.md as read now: a session keeps the one it
              first loaded. */}
          <Chip title={skill.manifestDigest}>
            Version {skill.manifestDigest.replace(/^sha256:/, "").slice(0, 12)}
          </Chip>
          {/* Only agents that can call each of these are offered the skill. */}
          {skill.requiredTools.map((tool) => (
            <Chip key={tool} icon={<Wrench aria-hidden />}>
              Requires {tool}
            </Chip>
          ))}
        </>
      }
      notice={
        <Notice tone="info" icon={<Radio />}>
          <span>This skill is read live from </span>
          <Link
            href={`/mcp/registry/${skill.catalogId}`}
            className="font-medium text-link underline-offset-4 hover:underline"
          >
            {skill.serverName}
          </Link>
          <span>
            . Its content is not copied or versioned in {appName}; reload the
            page to read the latest.
          </span>
        </Notice>
      }
      manifest={manifest}
      files={skill.files}
      archive={skillArchiveFiles({ manifest, files: skill.files })}
    />
  );
}
