"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { useId } from "react";
import { batteryDisplayName } from "@/app/openappa/_parts/battery-display-name";
import { RadioCard } from "@/components/radio-card";
import { RadioGroup } from "@/components/ui/radio-group";

/**
 * Whether a move binds the credentials of the environment the server leaves
 * in the one it goes to, for the batteries that allow it, or moves none.
 */
export type BatteriesMoveChoice = "bring" | "leave";

type MovedBattery = NonNullable<
  archestraApiTypes.GetOpenappaServerRulesMovePreviewResponses["200"]["batteries"]
>[number];

/**
 * The batteries the environment a server leaves connects with credentials of
 * its own: for each, what it reads where the server goes. Where the mover may
 * take the credential along, the choice is asked once for all of them, and
 * nothing is taken unless it is chosen.
 */
export function MovedBatteries({
  batteries,
  server,
  from,
  to,
  value,
  onChange,
}: {
  batteries: readonly MovedBattery[];
  /** The server's name. */
  server: string;
  /** The names of the environment it leaves and of the one it goes to. */
  from: string;
  to: string;
  value: BatteriesMoveChoice;
  onChange: (value: BatteriesMoveChoice) => void;
}) {
  const baseId = useId();
  if (batteries.length === 0) return null;
  const bringable = batteries.filter((battery) => battery.canBring);
  const names = bringable
    .map((battery) => batteryDisplayName(battery.battery))
    .join(", ");
  const keys = [
    ...new Set(bringable.flatMap((battery) => battery.credentials)),
  ];
  return (
    <section aria-label="Batteries" className="space-y-2">
      <h3 className="text-sm font-medium">Batteries</h3>
      <ul className="space-y-1.5">
        {batteries.map((battery) => (
          <li key={battery.battery} className="text-sm">
            {movedBatterySentence({ battery, server, from, to })}
          </li>
        ))}
      </ul>
      {bringable.length > 0 ? (
        <RadioGroup
          aria-label={`Credentials for ${to}`}
          value={value}
          onValueChange={(next) =>
            onChange(next === "bring" ? "bring" : "leave")
          }
          className="grid gap-2"
        >
          <RadioCard
            id={`${baseId}-bring`}
            value="bring"
            title={`Use ${keys.join(", ")} in ${to}`}
            detail={`The same credential as in ${from}. Every server in ${to} that uses ${names} will use it.`}
          />
          <RadioCard
            id={`${baseId}-leave`}
            value="leave"
            title="Move without a credential"
            detail={[
              ...new Set(
                bringable.map((battery) =>
                  battery.target === "organization"
                    ? `${server} uses the organization's credential in ${to}.`
                    : `${batteryDisplayName(battery.battery)}'s basic rules apply in ${to}. Lookups stop until someone chooses a credential.`,
                ),
              ),
            ].join(" ")}
          />
        </RadioGroup>
      ) : null}
    </section>
  );
}

/** What one battery reads in the environment the server goes to. */
function movedBatterySentence(params: {
  battery: MovedBattery;
  server: string;
  from: string;
  to: string;
}): string {
  const { battery, server, from, to } = params;
  const name = batteryDisplayName(battery.battery);
  const keys =
    battery.targetCredentials.length > 0
      ? `, ${battery.targetCredentials.join(", ")}`
      : "";
  switch (battery.target) {
    case "own":
      return `${to} connects ${name} with its own credential${keys}. ${server} will use it. The credential from ${from} is not copied.`;
    case "organization":
      return `In ${to}, ${name} uses the organization's credential${keys}. ${server} will use it.`;
    case "none":
      return battery.canBring
        ? `${to} does not connect ${name} yet.`
        : `${to} does not connect ${name} yet. ${name}'s basic rules apply in ${to}. Lookups stop until someone chooses a credential for ${to}.`;
  }
}
