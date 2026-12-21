import { useCallback, useState } from "react";
import { toast } from "sonner";
import { type BlobProvider, testBlobProvider } from "@/lib/blob-provider.query";
import { reportBulkOutcome, runBulkAction } from "@/lib/bulk-action";
import { getApiErrorMessage } from "@/lib/utils/api";

export type BlobProviderTestResult = {
  success: boolean;
  message: string;
  at: Date;
};

/**
 * Connection tests of saved blob providers: which are running, the last
 * result of each, and `run` for one or many. One provider's result is a
 * toast of its own; several are reported as one outcome.
 */
export function useBlobProviderTests() {
  const [testingIds, setTestingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [results, setResults] = useState<
    Record<string, BlobProviderTestResult | undefined>
  >({});

  const run = useCallback(async (targets: readonly BlobProvider[]) => {
    const ids = targets.map((provider) => provider.id);
    setTestingIds((current) => new Set([...current, ...ids]));
    const record = (id: string, result: Omit<BlobProviderTestResult, "at">) =>
      setResults((current) => ({
        ...current,
        [id]: { ...result, at: new Date() },
      }));
    const outcome = await runBulkAction({
      items: targets,
      describe: (provider) => provider.name,
      run: async (provider) => {
        try {
          const result = await testBlobProvider(provider.id);
          record(provider.id, result);
          if (!result.success) throw new Error(result.message);
        } catch (error) {
          record(provider.id, {
            success: false,
            message: getApiErrorMessage(error),
          });
          throw error;
        } finally {
          setTestingIds((current) => {
            const next = new Set(current);
            next.delete(provider.id);
            return next;
          });
        }
      },
    });
    if (targets.length === 1) {
      const failure = outcome.failed[0];
      if (failure) {
        toast.error(`${targets[0].name}: connection failed`, {
          description: failure.error,
        });
      } else {
        toast.success(`${targets[0].name}: connection works`);
      }
      return;
    }
    reportBulkOutcome({
      outcome,
      verb: "Connected to",
      failureVerb: "connect to",
      failureParticiple: "reached",
      noun: "blob provider",
    });
  }, []);

  return { testingIds, results, run };
}
