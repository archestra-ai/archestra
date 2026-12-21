"use client";

import {
  ENVIRONMENT_DEFAULTABLE_RESOURCE_LABELS,
  ENVIRONMENT_DEFAULTABLE_RESOURCES,
} from "@archestra/shared";
import { Button } from "@/components/kit/button";
import { Dialog } from "@/components/kit/dialog";
import { Field } from "@/components/kit/field";
import { Select } from "@/components/kit/select";
import {
  useEnvironments,
  useUpdateEnvironmentResourceDefaults,
} from "@/lib/environment.query";
import { useDefaultEnvironment } from "@/lib/organization.query";

/**
 * Where new resources of each kind land when whoever creates them picks no
 * environment. Each choice saves as it is made: the kinds are independent,
 * so there is nothing to confirm together.
 */
export function ResourceDefaultsDialog({
  open,
  onOpenChange,
  canEdit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canEdit: boolean;
}) {
  const { data: environmentList } = useEnvironments();
  const environments = environmentList?.environments ?? [];
  const resourceDefaults = environmentList?.resourceDefaults;
  const defaultEnvironment = useDefaultEnvironment();
  const update = useUpdateEnvironmentResourceDefaults();
  const options = [
    { value: DEFAULT_VALUE, label: defaultEnvironment.name },
    ...environments.map((environment) => ({
      value: environment.id,
      label: environment.name,
    })),
  ];

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      title="Where new resources land"
      description="Unless whoever creates them picks another environment. A change never moves resources that already exist."
      footer={
        <Button type="button" onClick={() => onOpenChange(false)}>
          Close
        </Button>
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        {ENVIRONMENT_DEFAULTABLE_RESOURCES.map((resource) => {
          const value = resourceDefaults?.[resource] ?? null;
          const chosen = environments.find(
            (environment) => environment.id === value,
          );
          const label = ENVIRONMENT_DEFAULTABLE_RESOURCE_LABELS[resource];
          return (
            <Field
              key={resource}
              label={label}
              hint={
                chosen
                  ? `Creators who may not deploy there fall back to ${defaultEnvironment.name}.`
                  : undefined
              }
            >
              <Select
                aria-label={label}
                options={options}
                value={value ?? DEFAULT_VALUE}
                disabled={!canEdit || update.isPending}
                onValueChange={(next) =>
                  update.mutate({
                    [resource]: next === DEFAULT_VALUE ? null : next,
                  })
                }
              />
            </Field>
          );
        })}
      </div>
    </Dialog>
  );
}

// === Internal helpers

const DEFAULT_VALUE = "\u0000default";
