import { vi } from "vitest";

export function mockToolBatch(
  dispatch: (input: string, policy?: unknown, encryption?: unknown) => unknown,
) {
  return async (
    raw: string,
    policy?: unknown,
    encryption?: unknown,
  ): Promise<string> => {
    const { session, calls } = JSON.parse(raw);
    return JSON.stringify(
      await Promise.all(
        calls.map(async (call: Record<string, unknown>) => {
          try {
            return JSON.parse(
              String(
                await dispatch(
                  JSON.stringify({ ...session, ...call }),
                  policy,
                  encryption,
                ),
              ),
            );
          } catch (error) {
            return {
              error: {
                code: (error as { code?: string }).code ?? "unknown",
                message: (error as Error).message,
              },
            };
          }
        }),
      ),
    );
  };
}
const dispatchHook =
  vi.fn<(input: string, policy?: unknown, encryption?: unknown) => unknown>();

/**
 * Stand-in for `@archestra/openappa-rs` in the proxy-level OpenAPPA tests. The
 * real native + PostgreSQL engine is exercised by openappa-rs/smoke.test.cjs.
 *
 * Each test file registers it itself, since `vi.mock` only hoists in the file
 * that calls it:
 *
 *   vi.mock("@archestra/openappa-rs", async () =>
 *     (await import("@/test/openappa-native-mock")).native);
 */
export const native = {
  collectOpenappaMetrics: vi.fn(() => ""),
  initializeOpenappa: vi.fn<(...args: unknown[]) => Promise<void>>(),
  /** Takes the hook event as JSON and answers with the decision as JSON. */
  dispatchHook,
  dispatchToolCalls: vi.fn(mockToolBatch(dispatchHook)),
  loadChildReturns: vi.fn(
    async (
      _organizationId: string,
      _parentSessionId: string,
    ): Promise<
      Array<{
        childSessionId: string;
        spawnCallId?: string;
        childNativeId?: string;
        value: string;
      }>
    > => [],
  ),
  loadChildRejections: vi.fn(
    async (
      _organizationId: string,
      _parentSessionId: string,
    ): Promise<
      Array<{
        childSessionId: string;
        spawnCallId?: string;
        childNativeId?: string;
        feedback: string;
      }>
    > => [],
  ),
  loadChildAddresses: vi.fn(
    async (
      _organizationId: string,
      _childSessionId: string,
    ): Promise<Array<{ parentSessionId: string; value: string }>> => [],
  ),
  /** The runtime's notice for a spawn whose return was deferred; none by default. */
  loadDeferredReturn: vi.fn(
    async (
      _lookup: { sessionId: string; spawnCallId: string },
      _policy?: unknown,
      _encryption?: unknown,
    ): Promise<{ notice: string; accept: string; discard: string } | null> =>
      null,
  ),
  /** All pending deferred child returns for a parent session; none by default. */
  loadParentDeferredReturns: vi.fn(
    async (
      _lookup: { sessionId: string },
      _policy?: unknown,
      _encryption?: unknown,
    ): Promise<
      Array<{
        childSessionId: string;
        childNativeId?: string;
        spawnCallId?: string;
        notice: string;
        accept: string;
        discard: string;
      }>
    > => [],
  ),
  /** The gateway's record of a remedy call; none by default. */
  readRemedyOutcome: vi.fn(
    async (
      _organizationId: string,
      _sessionId: string,
      _toolCallId: string,
      _encryption?: unknown,
    ): Promise<{
      state: "absent" | "pending" | "complete";
      decision?: string;
    }> => ({ state: "absent" }),
  ),
  // No batteries declared: the composed policy is the root alone.
  listBundledOpenappaBatteries: vi.fn(async () => []),
  parseOpenappaDeclarations: vi.fn(async () => ({
    include: [],
    serverAliases: [],
    credentials: [],
    routedAnnotators: [],
    runtimeCredentials: [],
    errors: [],
  })),
  validateHostedOpenappaPolicy: vi.fn(async () => []),
  checkOpenappaLines: vi.fn(async () => ({ refusals: [], withheld: [] })),
  getOpenappaSessionLineVariant: vi.fn(
    async (): Promise<"enforce" | "observe" | "enforce-approved" | null> =>
      null,
  ),
  composeOpenappaPolicy: vi.fn(async (input: { root: string }) => ({
    content: input.root,
    errors: [],
  })),
};
