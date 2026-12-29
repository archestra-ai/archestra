import { createHash } from "node:crypto";
import type { NocturnePromptHash } from "@/types/nocturne";

/** A prompt's hash as the core gives it (`nocturne_core::PieceMeta`). */
export function nocturnePromptHash(params: {
  sessionId: string;
  position: number;
  text: string;
}): NocturnePromptHash {
  return createHash("sha256")
    .update(JSON.stringify([params.sessionId, params.position, params.text]))
    .digest("hex") as NocturnePromptHash;
}
