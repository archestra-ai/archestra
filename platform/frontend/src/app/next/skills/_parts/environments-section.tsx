"use client";

import { EnvironmentDeployKindSchema } from "@archestra/shared";
import { EditCard } from "@/components/kit/card";
import { Field } from "@/components/kit/field";
import { Section } from "@/components/kit/section";
import { Select } from "@/components/kit/select";
import Link from "@/components/link";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useEnvironments } from "@/lib/environment.query";

const DEPLOY_KIND = EnvironmentDeployKindSchema.safeParse("skill").data;

/**
 * Which environments' agents may use the skill; none chosen is every
 * environment. Hidden while the organization has only its default
 * environment, as on the old page.
 */
export function EnvironmentsSection({
  value,
  onChange,
  open,
  onOpen,
  onCancel,
  revealEdit,
  readOnly,
}: {
  value: string[];
  onChange: (ids: string[]) => void;
  open: boolean;
  onOpen: () => void;
  onCancel: () => void;
  revealEdit: boolean;
  readOnly: boolean;
}) {
  const { data } = useEnvironments();
  const { data: canManage } = useHasPermissions({ environment: ["update"] });
  const environments = data?.environments ?? [];
  if (environments.length === 0) return null;

  const names = value.map(
    (id) => environments.find((each) => each.id === id)?.name ?? "Unknown",
  );
  const summary =
    names.length === 0 ? (
      <p>All environments</p>
    ) : (
      <p>
        Only <span className="text-foreground">{names.join(", ")}</span>
      </p>
    );
  return (
    <Section
      title="Environments"
      summary={summary}
      onEdit={readOnly ? undefined : onOpen}
      revealEdit={revealEdit}
      open={open && !readOnly}
    >
      <EditCard onCancel={onCancel}>
        <Field
          label="Environments"
          optional
          hint={
            <>
              <span>Leave empty for every environment. </span>
              {canManage && (
                <Link
                  href="/settings/environments"
                  className="text-link underline-offset-4 hover:underline"
                >
                  Manage environments
                </Link>
              )}
            </>
          }
        >
          <Select
            multiple
            value={value}
            onValueChange={onChange}
            placeholder="All environments"
            options={environments.map((environment) => {
              const deployable = DEPLOY_KIND
                ? environment.deployKinds.includes(DEPLOY_KIND)
                : environment.canDeploy;
              return {
                value: environment.id,
                label: environment.name,
                description: deployable
                  ? (environment.description ?? undefined)
                  : "Restricted. Ask an administrator for access to deploy here.",
                // A restricted one stays removable once assigned.
                disabled: !deployable && !value.includes(environment.id),
              };
            })}
          />
        </Field>
      </EditCard>
    </Section>
  );
}
