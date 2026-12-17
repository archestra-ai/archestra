import type {
  PolicyBattery,
  PolicyDeclarations,
} from "@/lib/openappa-batteries.query";

export type BatteryCredential = PolicyBattery["credentials"][number];

/**
 * The credential rows a battery's dialog shows. An included battery shows what
 * its composition binds. One not included yet reads the organization's table
 * like any other: a variable an included battery composes has that battery's
 * key and source, and otherwise a stored binding fills it.
 */
export function batteryCredentials(params: {
  declarations: Pick<PolicyDeclarations, "batteries" | "credentialBindings">;
  name: string;
  /** The variables the battery's manifest reads. */
  variables: readonly string[];
}): BatteryCredential[] {
  const { declarations, name, variables } = params;
  const included = declarations.batteries.find(
    (battery) => battery.name === name,
  );
  if (included) return included.credentials;
  const composed = new Map(
    declarations.batteries.flatMap((battery) =>
      battery.credentials.map(
        (credential) => [credential.variable, credential] as const,
      ),
    ),
  );
  const stored = new Map(
    declarations.credentialBindings.map(
      (binding) => [binding.variable, binding.key] as const,
    ),
  );
  return variables.map((variable) => {
    const known = composed.get(variable);
    if (known) return known;
    const key = stored.get(variable) ?? null;
    return {
      variable,
      key,
      source: key === null ? null : "binding",
      readers: [],
    };
  });
}

/**
 * The credential rows of one named environment's own connection of a
 * battery: each variable with the key bound for that environment, whether or
 * not its policy includes the battery yet. A variable's readers are the
 * batteries that environment connects for itself, which share its binding.
 */
export function environmentBatteryCredentials(params: {
  declarations: Pick<
    PolicyDeclarations,
    "batteries" | "environmentCredentialBindings"
  >;
  name: string;
  /** The environment's id. */
  environment: string;
  /** The variables the battery's manifest reads. */
  variables: readonly string[];
}): BatteryCredential[] {
  const { declarations, name, environment, variables } = params;
  const connected = declarations.batteries.flatMap((battery) => {
    const connection = battery.connections.find(
      (candidate) => candidate.environment === environment,
    );
    return connection ? [{ name: battery.name, connection }] : [];
  });
  const own = connected.find((battery) => battery.name === name)?.connection;
  const stored = new Map(
    declarations.environmentCredentialBindings
      .filter((binding) => binding.environment === environment)
      .map((binding) => [binding.variable, binding.key] as const),
  );
  return variables.map((variable) => {
    const key =
      own?.credentials.find((credential) => credential.variable === variable)
        ?.key ??
      stored.get(variable) ??
      null;
    return {
      variable,
      key,
      source: key === null ? null : "binding",
      readers: connected
        .filter(({ connection }) =>
          connection.credentials.some(
            (credential) => credential.variable === variable,
          ),
        )
        .map((battery) => battery.name),
    };
  });
}
