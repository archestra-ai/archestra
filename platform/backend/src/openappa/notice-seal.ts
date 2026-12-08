/**
 * The proxy's seal on a notice whose ruling it answers itself. The client
 * echoes the notice back on every later request, so a sealed ruling answers
 * the call's result for as long as the conversation lasts, with no host-side
 * record to expire.
 *
 * The seal covers the organization, caller, session, the call id the notice
 * records, the tool, the ruling and how it answers: it cannot be moved to
 * another conversation or call, and a changed ruling no longer verifies.
 * Keyed like delegation markers, from the offer signing secret under a label
 * of its own.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import config from "@/config";
import type { OpenAppaSession } from "@/types/openappa-session";
import type { NoticeAnswer, NoticeSeal } from "./notice";

type SealedFields = {
  session: Pick<
    OpenAppaSession,
    "organization_id" | "caller_id" | "session_id"
  >;
  /** The call id the notice records, as written in it. */
  callId: string;
  tool: string;
  ruling: string;
  answers: NoticeAnswer;
};

/** The seal for a notice the proxy answers itself; none without a secret. */
export function sealNotice(fields: SealedFields): NoticeSeal | undefined {
  const key = sealKey();
  return key ? { answers: fields.answers, mac: macOf(key, fields) } : undefined;
}

/** Whether `seal` is this server's seal on exactly these fields. */
export function isSealedNotice(
  fields: Omit<SealedFields, "answers"> & { seal: NoticeSeal },
): boolean {
  const key = sealKey();
  if (!key) return false;
  const actual = Buffer.from(fields.seal.mac, "utf8");
  const expected = Buffer.from(
    macOf(key, { ...fields, answers: fields.seal.answers }),
    "utf8",
  );
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// ===

const SEAL_KEY_LABEL = "openappa-notice-seal-v1";

function sealKey(): Buffer | undefined {
  const secret = config.openappa.offerSigningSecret;
  if (secret.length === 0) return undefined;
  // A key of its own, so a notice seal can stand in for no other signature
  // made with the same secret.
  return createHmac("sha256", secret).update(SEAL_KEY_LABEL).digest();
}

function macOf(key: Buffer, fields: SealedFields): string {
  return createHmac("sha256", key)
    .update(
      JSON.stringify([
        "v1",
        fields.session.organization_id,
        fields.session.caller_id ?? "",
        fields.session.session_id,
        fields.callId,
        fields.tool,
        fields.ruling,
        fields.answers,
      ]),
    )
    .digest("hex");
}
