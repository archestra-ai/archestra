import { nocturnePieceId } from "@/models/nocturne-evidence";
import {
  type NocturneIntentEvidence,
  intentPromptsOf,
  sameIntent,
} from "@/models/nocturne-feedback";
import type { NocturneProposalIdentity } from "@/models/nocturne-proposal";

/**
 * Whether the proposal at an index is superseded by one of a later run that
 * proposes what it does: of the same kind, scope and canonical repo (and,
 * for personal ones, the same people), with the same intent or fingerprint,
 * or resting mostly on the same prompts, else pieces (`sameIntent`, which
 * catches a change re-proposed under another name). A handoff is one
 * problem: only its issue (its intent key) or its very brief supersedes it,
 * never a sibling handoff of another problem on the same sessions; one
 * stored before handoffs had an issue still goes by its evidence.
 *
 * Whatever its kind and target, one nobody rated or applied is superseded
 * too when a later run withdrew it, or proposed for the same people from one
 * of its insights: an insight has one open answer. Only a proposal of a run
 * after the last that found it still needed supersedes it, in every way: what
 * that run proposed, it proposed beside it.
 *
 * Indexed by group, intent, fingerprint, insight, piece and prompt, so only
 * proposals that share one are compared.
 */
export function supersededAmong(
  identities: NocturneProposalIdentity[],
): (index: number) => boolean {
  const groupOf = (identity: NocturneProposalIdentity) =>
    JSON.stringify([
      identity.changeKind,
      identity.recipient,
      identity.scope,
      identity.canonicalRepo,
      identity.scope === "team" ? null : identity.citedPeople,
    ]);
  const recipientsOf = (identity: NocturneProposalIdentity) =>
    JSON.stringify(
      identity.scope === "team"
        ? [identity.scope, identity.canonicalRepo]
        : [identity.scope, ...identity.citedPeople],
    );
  const evidence: NocturneIntentEvidence[] = identities.map((identity) => ({
    pieces: identity.pieces.map(nocturnePieceId),
    prompts: intentPromptsOf(identity.pieces),
  }));
  // A piece or a prompt the proposal rests on: a session cut anew names its
  // pieces otherwise, but not its prompts.
  const keysOf = ({ pieces, prompts }: NocturneIntentEvidence) =>
    new Set([...pieces, ...(prompts ?? [])]);
  // The newest run of each (group, intent) and (group, fingerprint), and the
  // proposals of each (group, piece).
  const newest = new Map<string, number>();
  const citing = new Map<string, number[]>();
  const note = (key: string, runSeq: number) =>
    newest.set(key, Math.max(newest.get(key) ?? runSeq, runSeq));
  identities.forEach((identity, index) => {
    const group = groupOf(identity);
    if (identity.intentKey !== null)
      note(`${group}\nintent\n${identity.intentKey}`, identity.runSeq);
    if (identity.fingerprint !== null)
      note(`${group}\nfingerprint\n${identity.fingerprint}`, identity.runSeq);
    for (const insight of identity.insightIds) {
      note(`${recipientsOf(identity)}\ninsight\n${insight}`, identity.runSeq);
    }
    for (const piece of keysOf(evidence[index])) {
      const key = `${group}\n${piece}`;
      citing.set(key, [...(citing.get(key) ?? []), index]);
    }
  });
  return (index) => {
    const identity = identities[index];
    const group = groupOf(identity);
    const stoodUntil = Math.max(identity.runSeq, identity.stoodRunSeq ?? 0);
    const later = (key: string) => (newest.get(key) ?? stoodUntil) > stoodUntil;
    if (
      !identity.settled &&
      (identity.withdrawn ||
        identity.insightIds.some((insight) =>
          later(`${recipientsOf(identity)}\ninsight\n${insight}`),
        ))
    ) {
      return true;
    }
    if (
      (identity.intentKey !== null &&
        later(`${group}\nintent\n${identity.intentKey}`)) ||
      (identity.fingerprint !== null &&
        later(`${group}\nfingerprint\n${identity.fingerprint}`))
    ) {
      return true;
    }
    if (identity.issueKeyed) return false;
    const sharing = new Set(
      [...keysOf(evidence[index])].flatMap(
        (piece) => citing.get(`${group}\n${piece}`) ?? [],
      ),
    );
    return [...sharing].some(
      (other) =>
        identities[other].runSeq > stoodUntil &&
        sameIntent(evidence[other], evidence[index]),
    );
  };
}
