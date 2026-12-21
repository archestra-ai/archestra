import { z } from "zod";
import { nocturneCore } from "@/services/nocturne-pipeline/core";
import type { KeyedNotifier } from "@/services/pg-notify-hub";
import { sharedNotifyHub } from "@/services/shared-notify-hub";
import type { NocturneSink } from "./nocturne-sink";

/**
 * The person's computer: the `archestra` program there applies a personal
 * change to their own files (`archestra nocturne apply`). An apply here only
 * wakes the program's tray icon; the apply stays running until the program
 * says how it went.
 */
export const nocturneDeviceSink: NocturneSink = {
  id: "archestra_cli",

  // Asking again while an apply waits for the computer asks once more.
  staleAfterMs: 0,

  // A personal rule, skill edit or new skill, with edits, for a file in the
  // person's home folder.
  accepts: (proposal) =>
    proposal.scope === "personal" &&
    (proposal.changeKind === "rule" ||
      proposal.changeKind === "skill_edit" ||
      proposal.changeKind === "new_skill") &&
    nocturneCore.sinkPath(proposal.target, true) !== null &&
    proposal.body.edits.length > 0,

  refusal: ({ superseded, callersOwn }) =>
    callersOwn && !superseded
      ? null
      : "Only the person this proposal comes from can apply it.",

  async apply({ organizationId, userId }) {
    await deviceApplies.notify({ organizationId, userId });
    return { state: "running" };
  },
};

/**
 * Wake-ups for the tray icons that wait for a click on Apply or Undo, keyed
 * by the person.
 */
export const deviceApplies = {
  async notify(person: DevicePerson): Promise<void> {
    await notifier.notify(keyOf(person));
  },

  async wait(params: {
    person: DevicePerson;
    timeoutMs: number;
    signal: AbortSignal;
  }): Promise<void> {
    await notifier.wait({
      key: keyOf(params.person),
      timeoutMs: params.timeoutMs,
      abortSignal: params.signal,
    });
  },
};

// === internal ===

type DevicePerson = { organizationId: string; userId: string };

const notifier: KeyedNotifier = sharedNotifyHub.channel(
  "nocturne_device_applies",
);

function keyOf(person: DevicePerson): string {
  return `${person.organizationId}:${person.userId}`;
}

/**
 * When the person's computer applied the change of a done apply, from its
 * `ref`; null when the `ref` does not say.
 */
export function deviceAppliedAtOf(
  ref: Record<string, unknown> | null,
): string | null {
  return DeviceApplyRefSchema.safeParse(ref).data?.appliedAt ?? null;
}

const DeviceApplyRefSchema = z.object({
  appliedAt: z.iso.datetime({ offset: true }),
});
