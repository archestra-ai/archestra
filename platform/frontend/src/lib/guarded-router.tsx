"use client";

import {
  AppRouterContext,
  type AppRouterInstance,
} from "next/dist/shared/lib/app-router-context.shared-runtime";
import { useRouter } from "next/navigation";
import { type ReactNode, useContext, useMemo } from "react";
import { navigationGuard } from "@/lib/navigation-guard";

const GUARDED_NAV_FN = Symbol.for("archestra.guardedRouterNav");

type GuardableNavFn = ((...args: never[]) => void) & {
  [GUARDED_NAV_FN]?: true;
};

function wrapRouterInstance(router: AppRouterInstance): AppRouterInstance {
  if (
    !router ||
    typeof router.push !== "function" ||
    (router.push as GuardableNavFn)[GUARDED_NAV_FN]
  ) {
    return router;
  }
  const push: AppRouterInstance["push"] = (href, options) => {
    navigationGuard.request(href, () => {
      if (options === undefined) {
        router.push(href);
      } else {
        router.push(href, options);
      }
    });
  };
  Object.assign(push, { [GUARDED_NAV_FN]: true });

  const replace: AppRouterInstance["replace"] =
    typeof router.replace === "function"
      ? Object.assign(
          ((href, options) => {
            navigationGuard.request(href, () => {
              if (options === undefined) {
                router.replace(href);
              } else {
                router.replace(href, options);
              }
            });
          }) as AppRouterInstance["replace"],
          { [GUARDED_NAV_FN]: true },
        )
      : router.replace;

  return {
    ...router,
    push,
    replace,
  };
}

/**
 * Wraps Next.js's `AppRouterContext` so every `useRouter().push` and
 * `useRouter().replace` inside the authenticated shell routes through
 * `navigationGuard.request(...)`.
 */
export function NavigationGuardRouterProvider({
  children,
}: {
  children: ReactNode;
}) {
  const parentRouter = useContext(AppRouterContext);
  const guardedRouter = useMemo(
    () => (parentRouter ? wrapRouterInstance(parentRouter) : null),
    [parentRouter],
  );
  if (!guardedRouter) {
    return <>{children}</>;
  }
  return (
    <AppRouterContext.Provider value={guardedRouter}>
      {children}
    </AppRouterContext.Provider>
  );
}

/**
 * Adapter around `next/navigation`'s `useRouter()` that also routes `push` and
 * `replace` through `navigationGuard.request(...)` when unit tests mock
 * `next/navigation` without mounting `NavigationGuardRouterProvider`.
 */
export function useGuardedRouter(): AppRouterInstance {
  const router = useRouter();
  return useMemo(() => wrapRouterInstance(router), [router]);
}
