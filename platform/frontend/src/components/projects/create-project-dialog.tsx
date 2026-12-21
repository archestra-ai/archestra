"use client";

import {
  PROJECT_DESCRIPTION_MAX_LENGTH,
  PROJECT_NAME_MAX_LENGTH,
} from "@archestra/shared";
import { useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { AdvancedLabelsSection } from "@/components/advanced-labels-section";
import type { ProfileLabel, ProfileLabelsRef } from "@/components/agent-labels";
import { AgentSelector } from "@/components/agent-selector";
import { IdentityFields } from "@/components/identity-fields";
import { StandardFormDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { FieldDescription } from "@/components/ui/field-description";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { DialogCancelButton } from "@/components/unsaved-changes-guard";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useRouter } from "@/lib/navigation";
import { useCreateProject } from "@/lib/projects/projects.query";

type CreateProjectForm = {
  name: string;
  description: string;
  icon: string | null;
  defaultAgentId: string | null;
};

/** Sentinel for "no pinned agent" — the picker cannot hold an empty value. */
const NO_DEFAULT_AGENT = "__org_default__";

/**
 * The New project dialog: name, icon, description, default agent and
 * labels. Opens the new project's page once created.
 */
export function CreateProjectDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const form = useForm<CreateProjectForm>({
    defaultValues: {
      name: "",
      description: "",
      icon: null,
      defaultAgentId: null,
    },
    mode: "onChange",
  });
  const createProject = useCreateProject();
  const [labels, setLabels] = useState<ProfileLabel[]>([]);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  // Without `agent:read` the list comes back empty, which would read as "this
  // org has no agents" rather than "not yours to set" — hide the field instead.
  const { data: canReadAgents } = useHasPermissions({ agent: ["read"] });
  // A new project is unshared and you are its owner, so anything you can run
  // qualifies. Sharing it later narrows the offer (and drops a pin the new
  // audience cannot reach) in the edit dialog.
  const icon = form.watch("icon");
  const name = form.watch("name");
  const description = form.watch("description");
  const defaultAgentId = form.watch("defaultAgentId");
  const hasLengthError =
    name.length > PROJECT_NAME_MAX_LENGTH ||
    description.length > PROJECT_DESCRIPTION_MAX_LENGTH;

  const onSubmit = form.handleSubmit(
    async ({ name, description, icon, defaultAgentId }) => {
      const nextLabels = labelsRef.current?.saveUnsavedLabel() ?? labels;
      const project = await createProject.mutateAsync({
        name: name.trim(),
        description: description.trim() || null,
        icon,
        defaultAgentId,
        labels: nextLabels,
      });
      if (project) {
        form.reset();
        setLabels([]);
        onOpenChange(false);
        router.push(`/projects/${project.id}`);
      }
    },
  );

  return (
    <StandardFormDialog
      open={open}
      onOpenChange={onOpenChange}
      title="New project"
      description="Files the agent saves in this project are kept together and show up in your files."
      size="medium"
      isDirty={form.formState.isDirty || labels.length > 0}
      onSubmit={onSubmit}
      bodyClassName="space-y-4"
      footer={
        <>
          <DialogCancelButton>Cancel</DialogCancelButton>
          <Button
            type="submit"
            disabled={
              createProject.isPending || !name.trim().length || hasLengthError
            }
          >
            Create
          </Button>
        </>
      }
    >
      <IdentityFields
        icon={icon}
        onIconChange={(next) =>
          form.setValue("icon", next, { shouldDirty: true })
        }
        fallbackType="project"
        label={<Label htmlFor="new-project-name">Name *</Label>}
      >
        <Input
          autoFocus
          id="new-project-name"
          maxLength={PROJECT_NAME_MAX_LENGTH}
          aria-invalid={!!form.formState.errors.name}
          {...form.register("name", {
            required: "Project name is required.",
            maxLength: {
              value: PROJECT_NAME_MAX_LENGTH,
              message: `Project name must be ${PROJECT_NAME_MAX_LENGTH} characters or fewer.`,
            },
          })}
        />
        {form.formState.errors.name?.message && (
          <p className="text-xs text-destructive">
            {form.formState.errors.name.message}
          </p>
        )}
      </IdentityFields>

      <div className="space-y-2">
        <Label htmlFor="new-project-description">Description</Label>
        <Textarea
          id="new-project-description"
          placeholder="What is this project about?"
          rows={3}
          maxLength={PROJECT_DESCRIPTION_MAX_LENGTH}
          aria-invalid={!!form.formState.errors.description}
          {...form.register("description", {
            maxLength: {
              value: PROJECT_DESCRIPTION_MAX_LENGTH,
              message: `Description must be ${PROJECT_DESCRIPTION_MAX_LENGTH} characters or fewer.`,
            },
          })}
        />
        {form.formState.errors.description?.message && (
          <p className="text-xs text-destructive">
            {form.formState.errors.description.message}
          </p>
        )}
      </div>

      {canReadAgents === true && (
        <div className="space-y-2">
          <Label>Default agent</Label>
          <FieldDescription>
            Preselected for new chats and scheduled tasks in this project.
          </FieldDescription>
          <AgentSelector
            mode="single"
            remote={{
              filters: { agentType: "agent", excludeBuiltIn: true },
              enabled: open && canReadAgents === true,
            }}
            value={defaultAgentId ?? NO_DEFAULT_AGENT}
            onValueChange={(value) =>
              form.setValue(
                "defaultAgentId",
                value === NO_DEFAULT_AGENT ? null : value,
                { shouldDirty: true },
              )
            }
            hint="Any agent you can use"
            sentinelOption={{
              value: NO_DEFAULT_AGENT,
              label: "Default",
            }}
            className="w-full"
          />
        </div>
      )}
      <AdvancedLabelsSection
        collapsible
        ref={labelsRef}
        labels={labels}
        onLabelsChange={setLabels}
      />
    </StandardFormDialog>
  );
}
