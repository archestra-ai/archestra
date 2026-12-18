import type { KeyedNotifier } from "@/services/pg-notify-hub";
import { sharedNotifyHub } from "@/services/shared-notify-hub";
import type { DreamerSink, DreamerSinkProposal } from "./dreamer-sink";

/**
 * The person's computer: the `archestra` program there applies a personal
 * change to their own files (`archestra dreamer apply`). An apply here only
 * wakes the program's tray icon; the apply stays running until the program
 * says how it went.
 */
export const dreamerDeviceSink: DreamerSink = {
  id: "archestra_cli",

  // Asking again while an apply waits for the computer asks once more.
  staleAfterMs: 0,

  accepts: acceptsOnDevice,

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
  "dreamer_device_applies",
);

function keyOf(person: DevicePerson): string {
  return `${person.organizationId}:${person.userId}`;
}

/**
 * Whether the `archestra` program on the person's computer applies the
 * proposal: a personal rule, skill edit or new skill, with edits, for a file
 * in their home folder. A setup change or a shared one is not.
 */
function acceptsOnDevice(proposal: DreamerSinkProposal): boolean {
  return (
    proposal.scope === "personal" &&
    (proposal.changeKind === "rule" ||
      proposal.changeKind === "skill_edit" ||
      proposal.changeKind === "new_skill") &&
    personalPathOf(proposal.target) !== null &&
    proposal.body.edits.length > 0
  );
}

/**
 * A path in the person's home folder, as dreamer-core's `PersonalPath` takes
 * it: `~/` then parts with no `.`, `..` or empty one, no backslash. Null for
 * anything else.
 */
function personalPathOf(raw: string): string | null {
  const path = raw.trim();
  if (!path.startsWith("~/")) return null;
  const parts = path.slice(2).split("/");
  const bad =
    parts.some((part) => part === "" || part === "." || part === "..") ||
    /[\\\0]/.test(path);
  return bad ? null : path;
}
