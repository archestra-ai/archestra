import { AUTH_VIEW_PATHS } from "@archestra/shared/route-table";
import { Suspense } from "react";
import { ErrorBoundary } from "@/app/_parts/error-boundary";
import { AuthPageWithInvitationCheck } from "@/app/auth/[path]/auth-page-with-invitation-check";
import { LoadingState } from "@/components/loading";
import { notFound, useParams } from "@/lib/navigation";

export default function AuthPage() {
  const { path } = useParams<{ path: string }>();
  if (!(AUTH_VIEW_PATHS as readonly string[]).includes(path)) notFound();

  return (
    <ErrorBoundary>
      <Suspense fallback={<LoadingState variant="fill" />}>
        <AuthPageWithInvitationCheck path={path} />
      </Suspense>
    </ErrorBoundary>
  );
}
