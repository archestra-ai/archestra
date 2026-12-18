import { dreamerEvidence } from "@/models/dreamer-evidence";

/** Publish the piece's record over whatever it holds when this is called. */
export async function publishOver(
  params: Omit<Parameters<typeof dreamerEvidence.publish>[0], "version">,
) {
  const { version } = await dreamerEvidence.read({
    piece: params.piece,
    promptHashes: params.record.promptHashes ?? null,
  });
  return dreamerEvidence.publish({ ...params, version });
}
