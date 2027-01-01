"use client";

import { FileX } from "lucide-react";
import { listBackLink } from "@/app/next/_parts/my-list";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { Skeleton } from "@/components/kit/skeleton";
import { cn } from "@/lib/utils/tailwind";

/** The page's frame while a skill loads: the title and an editor's height. */
export function SkillPageLoading() {
  return (
    <>
      <PageBar back={listBackLink("skills")} />
      <div className={cn(PAGE_COLUMN_CLASS, "space-y-8 pt-8")}>
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-96 w-full rounded-lg" />
      </div>
    </>
  );
}

export function SkillLoadError({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry: () => void;
}) {
  return (
    <>
      <PageBar back={listBackLink("skills")} />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <LoadError
          variant="page"
          title="Couldn't load this skill"
          error={error}
          onRetry={onRetry}
        />
      </div>
    </>
  );
}

export function SkillNotFound() {
  return (
    <>
      <PageBar back={listBackLink("skills")} />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <EmptyCard
          icon={FileX}
          title="Skill not found"
          description="It may have been deleted, or you may not have access to it."
        />
      </div>
    </>
  );
}
