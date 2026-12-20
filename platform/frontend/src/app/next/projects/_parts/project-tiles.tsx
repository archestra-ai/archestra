"use client";

import { MessageSquare, PinOff } from "lucide-react";
import { AgentIcon } from "@/components/agent-icon";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { Skeleton } from "@/components/kit/skeleton";
import { Tile, TileGrid } from "@/components/kit/tile";
import { Tooltip } from "@/components/kit/tooltip";
import Link from "@/components/link";
import {
  chatCount,
  newChatHref,
  type ProjectHandlers,
  type ProjectListItem,
  ProjectMenu,
  type ProjectReasons,
  projectHref,
} from "./project-rows";

/**
 * The projects the reader pinned, newest pin first, above the table. Each
 * opens the project; on hover it offers New chat and Unpin, and its menu
 * the row's other actions.
 */
export function ProjectTiles({
  projects,
  isLoading,
  reasonsFor,
  handlers,
}: {
  projects: ProjectListItem[];
  isLoading: boolean;
  reasonsFor: (project: ProjectListItem) => ProjectReasons;
  handlers: ProjectHandlers;
}) {
  if (isLoading && projects.length === 0) {
    return (
      <TileGrid aria-label="Pinned">
        <Skeleton className="h-[90px] rounded-lg" />
        <Skeleton className="h-[90px] rounded-lg" />
      </TileGrid>
    );
  }
  if (projects.length === 0) return null;
  return (
    <TileGrid aria-label="Pinned">
      {projects.map((project) => (
        <Tile
          key={project.id}
          icon={
            <AgentIcon icon={project.icon} fallbackType="project" size={16} />
          }
          title={project.name}
          href={projectHref(project)}
          description={project.description || undefined}
          chips={<Chip>{chatCount(project)}</Chip>}
          actions={
            <>
              <Button asChild size="sm">
                <Link href={newChatHref(project)}>
                  <MessageSquare />
                  <span>New chat</span>
                </Link>
              </Button>
              <Tooltip content="Unpin">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  icon
                  aria-label={`Unpin ${project.name}`}
                  onClick={() => handlers.onTogglePin(project)}
                >
                  <PinOff />
                </Button>
              </Tooltip>
            </>
          }
          menu={
            <ProjectMenu
              project={project}
              reasons={reasonsFor(project)}
              handlers={handlers}
            />
          }
        />
      ))}
    </TileGrid>
  );
}
