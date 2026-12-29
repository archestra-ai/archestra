"use client";

import {
  ENVIRONMENT_DEFAULTABLE_RESOURCE_LABELS,
  ENVIRONMENT_DEFAULTABLE_RESOURCES,
} from "@archestra/shared";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { Section } from "@/components/kit/section";
import { Select } from "@/components/kit/select";
import {
  useEnvironments,
  useUpdateEnvironmentResourceDefaults,
} from "@/lib/environment.query";
import { useDefaultEnvironment } from "@/lib/organization.query";

/**
 * The environment new resources of each kind start in when whoever creates
 * them picks none. Each choice saves as it is made: the kinds are
 * independent, so there is nothing to confirm together.
 */
export function ResourceDefaultsSection({ canEdit }: { canEdit: boolean }) {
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
    <Section
      title="Default environments"
      description={`Where new resources go unless their creator picks another. Someone who can't deploy there gets ${defaultEnvironment.name}. Existing resources don't move.`}
    >
      <RowList aria-label="Default environments">
        {ENVIRONMENT_DEFAULTABLE_RESOURCES.map((resource) => {
          const label = ENVIRONMENT_DEFAULTABLE_RESOURCE_LABELS[resource];
          return (
            <RowListItem
              key={resource}
              title={label}
              trailing={
                <Select
                  aria-label={label}
                  className="w-56"
                  options={options}
                  value={resourceDefaults?.[resource] ?? DEFAULT_VALUE}
                  disabled={!canEdit || update.isPending}
                  onValueChange={(next) =>
                    update.mutate({
                      [resource]: next === DEFAULT_VALUE ? null : next,
                    })
                  }
                />
              }
            />
          );
        })}
      </RowList>
    </Section>
  );
}

// === Internal helpers

const DEFAULT_VALUE = "\u0000default";
