"use client";

import { Folder, FolderPlus } from "lucide-react";
import { useState } from "react";
import { AdvancedSection } from "@/components/advanced-section";
import { ScheduleDialog } from "@/components/scheduled-tasks/schedule-dialog";
import { Label } from "@/components/ui/label";
import { SearchableSelect } from "@/components/ui/searchable-select";
import {
  useAllProjects,
  useCreateProject,
} from "@/lib/projects/projects.query";
import type { ScheduleTrigger } from "@/lib/schedule-trigger.query";

const AUTO_PROJECT = "__create_project__";

export function AgentScheduleCreateDialog({
  agentId,
  agentName,
  open,
  onOpenChange,
  onCreated,
}: {
  agentId: string;
  agentName: string;
  open: boolean;
  onOpenChange: (value: boolean) => void;
  onCreated: (schedule: ScheduleTrigger) => void;
}) {
  const [projectId, setProjectId] = useState(AUTO_PROJECT);
  const [createdProjectId, setCreatedProjectId] = useState<string | null>(null);
  const projects = useAllProjects({ enabled: open });
  const createProject = useCreateProject();
  const projectName = `${agentName} schedules`;
  const resolveProjectId = async () => {
    if (projectId !== AUTO_PROJECT) return projectId;
    if (createdProjectId) return createdProjectId;
    const project = await createProject.mutateAsync({
      name: projectName,
      defaultAgentId: agentId,
    });
    if (!project)
      throw new Error("The project couldn’t be created. Try again.");
    setCreatedProjectId(project.id);
    return project.id;
  };
  return (
    <ScheduleDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Create schedule"
      description="Run this agent on a recurring schedule."
      submitLabel="Create schedule"
      fixedAgent={{ id: agentId, name: agentName }}
      initialValues={{
        enabled: true,
        cronExpression: "0 9 * * *",
      }}
      resolveProjectId={resolveProjectId}
      onSaved={onCreated}
      projectField={
        <AdvancedSection>
          <div className="space-y-1.5">
            <Label htmlFor="agent-schedule-project">Project</Label>
            {projectId === AUTO_PROJECT && (
              <p
                id="agent-schedule-project-description"
                className="text-xs text-muted-foreground"
              >
                {createdProjectId
                  ? `This schedule will use the “${projectName}” project created for it, private to you by default.`
                  : `A project named “${projectName}” will be created for this schedule, private to you by default.`}
              </p>
            )}
            <SearchableSelect
              id="agent-schedule-project"
              ariaLabel="Project"
              className="w-full"
              aria-describedby={
                projectId === AUTO_PROJECT
                  ? "agent-schedule-project-description"
                  : undefined
              }
              value={projectId}
              onValueChange={setProjectId}
              searchPlaceholder="Search projects"
              emptyMessage="No matching projects."
              pinnedItems={[
                {
                  value: AUTO_PROJECT,
                  label: "Create automatically",
                  icon: <FolderPlus />,
                },
              ]}
              items={(projects.data ?? []).map((project) => ({
                value: project.id,
                label: project.name,
                icon: <Folder />,
              }))}
            />
          </div>
        </AdvancedSection>
      }
    />
  );
}
