"use client";

import { Route } from "lucide-react";
import { Button } from "@/components/kit/button";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import Link from "@/components/link";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  AutoRouterIdContext,
  useAutoRouter,
  useAutoRouters,
  useAutoRoutingState,
} from "@/lib/auto-routing.query";
import { useParams } from "@/lib/navigation";
import { RouterPage } from "../_parts/router-page";

/** /next: one page to read and edit an auto router. */
export default function AutoRouterDetailPage() {
  const { routerId } = useParams<{ routerId: string }>();
  return (
    <AutoRouterIdContext.Provider value={routerId}>
      <AutoRouterDetail />
    </AutoRouterIdContext.Provider>
  );
}

function AutoRouterDetail() {
  const query = useAutoRouter();
  const { data: routers = [] } = useAutoRouters();
  const stateQuery = useAutoRoutingState();
  const { data: canUpdate, isPending: permissionPending } = useHasPermissions({
    llmProxy: ["update"],
  });
  const router = query.data;

  if (query.isLoadingError || stateQuery.isLoadingError || router === null) {
    return (
      <>
        <PageBar
          back={{ label: "Auto Routing", href: "/next/llm/auto-routing" }}
        />
        <div className={PAGE_COLUMN_CLASS}>
          {router === null ? (
            <EmptyCard
              icon={Route}
              title="Auto router not found"
              description="It may have been deleted."
              action={
                <Button asChild>
                  <Link href="/next/llm/auto-routing">All auto routers</Link>
                </Button>
              }
            />
          ) : (
            <LoadError
              title="Couldn't load this auto router"
              error={query.error ?? stateQuery.error}
              onRetry={() => {
                void query.refetch();
                void stateQuery.refetch();
              }}
            />
          )}
        </div>
      </>
    );
  }
  if (!router || !stateQuery.data || permissionPending) return null;
  return (
    <RouterPage
      key={router.id}
      router={router}
      routers={routers}
      state={stateQuery.data}
      canUpdate={canUpdate === true}
    />
  );
}
