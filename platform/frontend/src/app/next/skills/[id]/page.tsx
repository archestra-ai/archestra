"use client";

import { useRef, useState } from "react";
import type { SkillDetail } from "@/app/skills/_parts/github-sync-panel";
import { useParams, useRouter } from "@/lib/navigation";
import { useSkill } from "@/lib/skills/skill.query";
import { SKILLS_LIST_HREF } from "../_parts/skill-list-model";
import { SkillPage } from "../_parts/skill-page";
import {
  SkillLoadError,
  SkillNotFound,
  SkillPageLoading,
} from "../_parts/skill-page-states";

/** /next/skills/[id]: one skill, viewed and edited in place. */
export default function NextSkillRecordPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const {
    data: skill,
    isPending,
    isError,
    error,
    refetch,
  } = useSkill(id, { toastOnError: false });

  // The last copy this mount saw. Deleted elsewhere, the page stays up on
  // it, so nothing typed is thrown away, and says the skill is gone.
  const held = useRef<SkillDetail | null>(null);
  if (skill) held.current = skill;
  const shown = skill ?? held.current;
  const isGone = !skill && !!held.current;
  // A delete from here refetches to null before the list opens; this keeps
  // "Skill not found" from flashing in between.
  const [leaving, setLeaving] = useState(false);

  if (shown && !leaving) {
    return (
      <SkillPage
        key={shown.id}
        skill={shown}
        isGone={isGone}
        onDeleted={() => {
          setLeaving(true);
          router.push(SKILLS_LIST_HREF);
        }}
      />
    );
  }
  if (isPending || leaving) return <SkillPageLoading />;
  // A request that failed is not a skill that does not exist.
  if (isError) {
    return <SkillLoadError error={error} onRetry={() => void refetch()} />;
  }
  return <SkillNotFound />;
}
