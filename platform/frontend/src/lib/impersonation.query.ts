import { archestraApiSdk } from "@archestra/shared";
import {
  type MutateOptions,
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { authQueryKeys, useHasPermissions } from "@/lib/auth/auth.query";
import { authClient } from "@/lib/clients/auth/auth-client";
import { useDisableImpersonation } from "@/lib/config/config.query";
import { impersonationEndedNotice } from "@/lib/impersonation-ended-notice";
import { navigationGuard } from "@/lib/navigation-guard";
import { clearPersistedQueryCache } from "@/lib/query-persistence";
import { throwOnApiError } from "@/lib/utils/api";

// The org-level RBAC permission member:impersonate is the source of truth
// (the backend keeps better-auth's system-level role in lockstep with it),
// so the UI offers impersonation exactly when the permission is held — and
// never when the deployment-level kill switch is on.
export function useCanImpersonate() {
  const disableImpersonation = useDisableImpersonation();
  const { data: hasImpersonatePermission } = useHasPermissions({
    member: ["impersonate"],
  });
  return disableImpersonation === false && !!hasImpersonatePermission;
}

export const impersonationKeys = {
  all: ["impersonation"] as const,
  candidates: () => [...impersonationKeys.all, "candidates"] as const,
};

/** One server-searched page stream of users the caller can impersonate. */
export function useImpersonationCandidatesPage({
  search,
  enabled,
}: {
  search: string;
  enabled: boolean;
}) {
  return useInfiniteQuery({
    queryKey: [...impersonationKeys.candidates(), search],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const { data, error } = await archestraApiSdk.getImpersonableUsers({
        signal,
        query: { search: search || undefined, cursor: pageParam, limit: 20 },
      });
      throwOnApiError(error, { toastOnError: false });
      if (!data) throw new Error("Impersonation candidates are unavailable");
      return data;
    },
    getNextPageParam: (page) => page.pagination.nextCursor ?? undefined,
    enabled,
    retry: false,
  });
}

function createReloadCancelError() {
  return new DOMException("Session switch canceled", "AbortError");
}

/**
 * How long `isReloading` stays latched waiting for `location.assign("/")` to
 * reach `pagehide` before treating the document as still active (for example,
 * when a browser extension or external handler cancels native unload).
 */
const SESSION_RELOAD_RECOVERY_MS = 2_000;

/**
 * Coordinates the full-document reload to `/` after a session switch:
 * - suppresses `useBeforeUnloadWhileDirty` because dirty-page confirmation was
 *   already resolved before mutating server state (or the return is forced by
 *   impersonation expiry);
 * - keeps `isReloading` true until `pagehide` fires;
 * - starts a timer before `location.assign("/")` (cancelled from `pagehide`) so
 *   that if `pagehide` has not fired after `SESSION_RELOAD_RECOVERY_MS`,
 *   `isReloading` releases and a one-shot focus/interaction listener completes
 *   session-query invalidation and deferred reload only if the document remains
 *   active (leaving a slow in-flight navigation untouched until `pagehide`).
 */
function useSessionBoundaryReload(queryClient: QueryClient) {
  const [isReloading, setIsReloading] = useState(false);
  const switchedKeyRef = useRef<string | null>(null);
  const cleanupAttemptRef = useRef<(() => void) | null>(null);
  const cleanupIdleRef = useRef<(() => void) | null>(null);

  useEffect(
    () => () => {
      cleanupAttemptRef.current?.();
      cleanupIdleRef.current?.();
    },
    [],
  );

  const triggerReload = useCallback(
    (switchedKey: string) => {
      cleanupAttemptRef.current?.();
      cleanupIdleRef.current?.();
      cleanupIdleRef.current = null;
      switchedKeyRef.current = switchedKey;
      setIsReloading(true);

      const releaseBeforeUnload = navigationGuard.suppressBeforeUnload();
      let beforeUnloadReleased = false;
      let pageHidden = false;
      let recovered = false;
      let recoveryTimer: ReturnType<typeof setTimeout> | null = null;

      const releaseBeforeUnloadOnce = () => {
        if (!beforeUnloadReleased) {
          beforeUnloadReleased = true;
          releaseBeforeUnload();
        }
      };

      const detachStayedListeners = () => {
        window.removeEventListener("pointerdown", completeStayedRecovery, true);
        window.removeEventListener("keydown", completeStayedRecovery, true);
        window.removeEventListener("focus", completeStayedRecovery);
        document.removeEventListener("visibilitychange", onVisibilityChange);
      };

      const detach = () => {
        if (recoveryTimer !== null) {
          clearTimeout(recoveryTimer);
          recoveryTimer = null;
        }
        detachStayedListeners();
        window.removeEventListener("pagehide", onPageHide);
        releaseBeforeUnloadOnce();
      };

      const completeStayedRecovery = () => {
        if (recovered || pageHidden) return;
        recovered = true;
        detach();
        cleanupAttemptRef.current = null;
        void queryClient.invalidateQueries({ queryKey: authQueryKeys.all });
        if (navigationGuard.hasActiveGuard()) {
          cleanupIdleRef.current = navigationGuard.onIdle(() => {
            if (switchedKeyRef.current !== null) {
              triggerReload(switchedKeyRef.current);
            }
          });
        }
      };

      const onVisibilityChange = () => {
        if (document.visibilityState === "visible") {
          completeStayedRecovery();
        }
      };

      const onRecoveryTimeout = () => {
        recoveryTimer = null;
        if (recovered || pageHidden) return;
        releaseBeforeUnloadOnce();
        setIsReloading(false);
        window.addEventListener("pointerdown", completeStayedRecovery, true);
        window.addEventListener("keydown", completeStayedRecovery, true);
        window.addEventListener("focus", completeStayedRecovery);
        document.addEventListener("visibilitychange", onVisibilityChange);
      };

      const onPageHide = () => {
        pageHidden = true;
        switchedKeyRef.current = null;
        detach();
        cleanupAttemptRef.current = null;
      };

      window.addEventListener("pagehide", onPageHide);
      recoveryTimer = setTimeout(onRecoveryTimeout, SESSION_RELOAD_RECOVERY_MS);
      cleanupAttemptRef.current = detach;
      window.location.assign("/");
    },
    [queryClient],
  );

  return {
    isReloading,
    switchedKeyRef,
    triggerReload,
  };
}

export function useImpersonateUser() {
  const queryClient = useQueryClient();
  const { isReloading, switchedKeyRef, triggerReload } =
    useSessionBoundaryReload(queryClient);
  const mutation = useMutation({
    mutationFn: async (userId: string) => {
      // By path: the admin plugin's client is not in the bundle.
      const result = await authClient.$fetch("/admin/impersonate-user", {
        method: "POST",
        body: { userId },
      });
      if (result.error) {
        throw result.error;
      }
      return result.data;
    },
    onSuccess: (_data, userId) => {
      // Hard reload to "/" — the impersonated session likely cannot access the
      // page the admin started from (e.g. /settings/roles requires ac:read).
      // Drop the refresh snapshot too, or navigation restores the admin's
      // session and permissions over the newly impersonated session.
      // No pre-unload toast: `location.assign` destroys the outgoing document
      // mid-animation, and `ImpersonationBanner` announces the new session.
      clearPersistedQueryCache();
      triggerReload(`impersonate:${userId}`);
    },
    onError: (error) => {
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to start impersonation",
      );
    },
  });
  const { mutate: rawMutate, mutateAsync: rawMutateAsync } = mutation;

  const mutate = useCallback(
    (
      userId: string,
      options?: MutateOptions<unknown, Error, string, unknown>,
    ) => {
      navigationGuard.confirmReload(() => {
        if (switchedKeyRef.current === `impersonate:${userId}`) {
          triggerReload(`impersonate:${userId}`);
          return;
        }
        rawMutate(userId, options);
      });
    },
    [rawMutate, switchedKeyRef, triggerReload],
  );

  const mutateAsync = useCallback(
    (
      userId: string,
      options?: MutateOptions<unknown, Error, string, unknown>,
    ) =>
      new Promise<unknown>((resolve, reject) => {
        navigationGuard.confirmReload(
          () => {
            if (switchedKeyRef.current === `impersonate:${userId}`) {
              triggerReload(`impersonate:${userId}`);
              resolve(undefined);
              return;
            }
            rawMutateAsync(userId, options).then(resolve, reject);
          },
          () => reject(createReloadCancelError()),
        );
      }),
    [rawMutateAsync, switchedKeyRef, triggerReload],
  );

  // Keep `isPending` latched via `isReloading` until `location.assign("/")`
  // unloads the document (or releases if an external handler cancels unload).
  return {
    ...mutation,
    mutate,
    mutateAsync,
    isPending: mutation.status === "pending" || isReloading,
  };
}

/**
 * How long before an impersonated session expires the app returns to the
 * impersonator's own session. The session has a fixed length and cannot be
 * extended; once it has expired there is no way back but signing in again,
 * so the app leaves while "Return to admin" still works. Two minutes cover
 * the once-a-minute timers of a background tab.
 */
export const IMPERSONATION_RETURN_MARGIN_MS = 2 * 60 * 1000;

/**
 * Return to the impersonator's own session. `"expiring"` is the app doing
 * so by itself, shortly before the impersonated session runs out.
 */
export function useStopImpersonating() {
  const queryClient = useQueryClient();
  const { isReloading, switchedKeyRef, triggerReload } =
    useSessionBoundaryReload(queryClient);
  const mutation = useMutation({
    // biome-ignore lint/suspicious/noConfusingVoidType: void lets callers pass nothing
    mutationFn: async (_reason: "expiring" | void) => {
      const result = await authClient.$fetch("/admin/stop-impersonating", {
        method: "POST",
        // An explicit JSON body. The OAuth client plugin rewrites the body
        // of every POST sent from a page whose address has a query string;
        // with none to start from, the rewritten one goes out without a
        // JSON content type and the server refuses it (415).
        body: {},
      });
      if (result.error) {
        throw result.error;
      }
      return result.data;
    },
    onSuccess: (_data, reason) => {
      // Same reasoning as impersonate — full reload restores every query
      // under the admin session and avoids the inverse permission mismatch.
      clearPersistedQueryCache();
      // The reload takes any outgoing toast with it; an automatic return
      // keeps the reason for the page that loads next.
      if (reason === "expiring") impersonationEndedNotice.remember("returned");
      triggerReload("admin");
    },
    onError: (error, reason) => {
      // Too late: the session ran out first. The session check finds that
      // and leads to the sign-in page.
      if (reason === "expiring") {
        void queryClient.refetchQueries({ queryKey: authQueryKeys.session() });
        return;
      }
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to return to admin session",
      );
    },
  });
  const { mutate: rawMutate, mutateAsync: rawMutateAsync } = mutation;

  const mutate = useCallback(
    (
      // biome-ignore lint/suspicious/noConfusingVoidType: matches mutationFn signature
      reason: "expiring" | void,
      // biome-ignore lint/suspicious/noConfusingVoidType: matches mutationFn signature
      options?: MutateOptions<unknown, Error, "expiring" | void, unknown>,
    ) => {
      if (reason === "expiring") {
        if (switchedKeyRef.current === "admin") {
          triggerReload("admin");
          return;
        }
        rawMutate(reason, options);
        return;
      }
      navigationGuard.confirmReload(() => {
        if (switchedKeyRef.current === "admin") {
          triggerReload("admin");
          return;
        }
        rawMutate(reason, options);
      });
    },
    [rawMutate, switchedKeyRef, triggerReload],
  );

  const mutateAsync = useCallback(
    (
      // biome-ignore lint/suspicious/noConfusingVoidType: matches mutationFn signature
      reason: "expiring" | void,
      // biome-ignore lint/suspicious/noConfusingVoidType: matches mutationFn signature
      options?: MutateOptions<unknown, Error, "expiring" | void, unknown>,
    ) => {
      if (reason === "expiring") {
        if (switchedKeyRef.current === "admin") {
          triggerReload("admin");
          return Promise.resolve(undefined);
        }
        return rawMutateAsync(reason, options);
      }
      return new Promise<unknown>((resolve, reject) => {
        navigationGuard.confirmReload(
          () => {
            if (switchedKeyRef.current === "admin") {
              triggerReload("admin");
              resolve(undefined);
              return;
            }
            rawMutateAsync(reason, options).then(resolve, reject);
          },
          () => reject(createReloadCancelError()),
        );
      });
    },
    [rawMutateAsync, switchedKeyRef, triggerReload],
  );

  return {
    ...mutation,
    mutate,
    mutateAsync,
    isPending: mutation.status === "pending" || isReloading,
  };
}
