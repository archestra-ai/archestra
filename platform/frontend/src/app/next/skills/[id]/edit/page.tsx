"use client";

import { useEffect } from "react";
import { useParams, useRouter, useSearchParams } from "@/lib/navigation";
import { skillPageHref } from "../../_parts/skill-list-model";
import { SkillPageLoading } from "../../_parts/skill-page-states";

/**
 * /next/skills/[id]/edit: kept for links already out there. The skill is
 * edited on its own page now; `?step=` named half of a wizard that no longer
 * exists, so it is dropped and the rest of the query travels along.
 */
export default function NextSkillEditRedirect() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const carried = new URLSearchParams(searchParams.toString());
  carried.delete("step");
  const rest = carried.toString();
  const href = rest ? `${skillPageHref(id)}?${rest}` : skillPageHref(id);

  useEffect(() => {
    router.replace(href);
  }, [href, router]);

  return <SkillPageLoading />;
}
