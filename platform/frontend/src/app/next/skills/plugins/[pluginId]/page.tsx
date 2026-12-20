"use client";

import { Puzzle } from "lucide-react";
import { skillArchiveFiles } from "@/app/skills/_parts/skill-draft";
import { Chip } from "@/components/kit/chip";
import { Notice } from "@/components/kit/notice";
import Link from "@/components/link";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useParams, useSearchParams } from "@/lib/navigation";
import { usePluginSkill } from "@/lib/skills/skill.query";
import { ReadOnlySkillPage } from "../../_parts/read-only-skill-page";
import {
  SkillLoadError,
  SkillNotFound,
  SkillPageLoading,
} from "../../_parts/skill-page-states";

/** /next/skills/plugins/[pluginId]?skillPath=: a skill a plugin brought. */
export default function NextPluginSkillPage() {
  const { pluginId } = useParams<{ pluginId: string }>();
  const skillPath = useSearchParams().get("skillPath") ?? "";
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
    <ReadOnlySkillPage
      name={skill.name}
      description={skill.description}
      chips={<Chip icon={<Puzzle aria-hidden />}>Plugin</Chip>}
      notice={
        <Notice tone="info" icon={<Puzzle />}>
          <span>This skill comes from </span>
          {canOpenPlugin ? (
            <Link
              href={`/next/plugins/${skill.pluginId}`}
              className="font-medium text-link underline-offset-4 hover:underline"
            >
              {skill.pluginName}
            </Link>
          ) : (
            <span className="font-medium">{skill.pluginName}</span>
          )}
          <span>
            , a plugin for {skill.clientType}. The plugin owns these files.
          </span>
        </Notice>
      }
      manifest={skill.manifest}
      files={skill.files}
      archive={skillArchiveFiles(skill)}
    />
  );
}
