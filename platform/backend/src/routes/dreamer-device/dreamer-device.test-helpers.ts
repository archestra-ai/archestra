import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import type { DreamerTestApp } from "@/test/dreamer-route-app";
import type { DreamerChangeKind } from "@/types/dreamer";
import routes from "./dreamer-device.routes";

export {
  bearer,
  signedInDevice,
} from "@/routes/session-upload/session-upload.test-helpers";

/** The routes, with no session: the program signs its calls with its device key. */
export async function dreamerDeviceApp(): Promise<FastifyInstanceWithZod> {
  const app = createFastifyInstance();
  await app.register(routes);
  return app;
}

/**
 * A proposal of a finished run, citing one session of `user` (personal) or
 * of two people (`withBob`, shared), as the Curator writes it. A later one
 * of the same `intentKey` supersedes it.
 */
export async function proposeTo(
  ctx: DreamerTestApp,
  params: {
    user: { id: string };
    target: string;
    changeKind?: DreamerChangeKind;
    withBob?: boolean;
    edits?: Array<{ old: string; new: string }>;
    intentKey?: string;
  },
): Promise<string> {
  const runId = await ctx.makeRun();
  const cite = (user: { id: string }) => ({
    pieceKey: `${user.id}-${runId}`,
    userId: user.id,
    canonicalRepo: "github.com/archestra-ai/archestra",
    day: "2026-12-01",
    contentHash: null,
  });
  const scope = params.withBob ? "team" : "personal";
  const edits = params.edits ?? [{ old: "", new: "- Ask before you push.\n" }];
  return ctx.makeProposal({
    runId,
    scope,
    changeKind: params.changeKind ?? "rule",
    target: params.target,
    intentKey: params.intentKey ?? `${params.target}-${runId}`,
    citations: params.withBob
      ? [cite(params.user), cite(ctx.bob)]
      : [cite(params.user)],
    body: {
      lesson: "Pushes went out unasked.",
      edits,
      text: edits.map((edit) => edit.new).join("\n"),
      new_skill: null,
    },
    lessonIds: [await ctx.makeLesson({ runId, scope, insightIds: [] })],
  });
}
