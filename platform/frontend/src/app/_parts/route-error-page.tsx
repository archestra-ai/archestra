import { type RouterProviderProps, useRouteError } from "react-router";
import { Button } from "@/components/ui/button";
import { errorReporting } from "@/lib/error-reporting";
import { NotFoundError } from "@/lib/navigation";
import NotFoundPage from "../not-found";

export const reportRouteError: NonNullable<RouterProviderProps["onError"]> = (
  error,
  info,
) => {
  if (error instanceof NotFoundError) return;
  errorReporting.captureException(
    error,
    info.errorInfo
      ? { extra: { componentStack: info.errorInfo.componentStack } }
      : undefined,
  );
};

/**
 * Shown in place of a page that threw while rendering or whose code failed to
 * load. A page that called `notFound()` gets the not-found page; anything
 * else is reported and gets a short message with a way to retry.
 */
export function RouteErrorPage() {
  const error = useRouteError();
  const isNotFound = error instanceof NotFoundError;

  if (isNotFound) return <NotFoundPage />;
  return (
    <div className="flex h-full w-full items-center justify-center p-6">
      <div className="flex max-w-md flex-col items-center gap-3 text-center">
        <h1 className="text-xl font-semibold">This page failed to load</h1>
        <p className="text-sm text-muted-foreground">
          Reload to try again. If it keeps happening, the error has been
          reported.
        </p>
        <Button variant="outline" onClick={() => window.location.reload()}>
          Reload
        </Button>
      </div>
    </div>
  );
}
