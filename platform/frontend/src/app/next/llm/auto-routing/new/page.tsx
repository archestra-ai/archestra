"use client";

import { Lock } from "lucide-react";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useAutoRouters, useAutoRoutingState } from "@/lib/auto-routing.query";
import { RouterPage } from "../_parts/router-page";

/** /next: a new auto router, on the router's own page. */
export default function NewAutoRouterPage() {
  const routersQuery = useAutoRouters();
  const stateQuery = useAutoRoutingState();
  const { data: canUpdate, isPending: permissionPending } = useHasPermissions({
    llmProxy: ["update"],
  });

  const failed = routersQuery.isLoadingError || stateQuery.isLoadingError;
  if (failed || canUpdate === false) {
    return (
      <>
        <PageBar
          back={{ label: "Auto Routing", href: "/next/llm/auto-routing" }}
        />
        <div className={PAGE_COLUMN_CLASS}>
          {failed ? (
            <LoadError
              title="Couldn't load auto routing"
              error={routersQuery.error ?? stateQuery.error}
              onRetry={() => {
                void routersQuery.refetch();
                void stateQuery.refetch();
              }}
            />
          ) : (
            <EmptyCard
              icon={Lock}
              title="You can't create auto routers"
              description="Ask an admin who manages the LLM proxy to create one."
            />
          )}
        </div>
      </>
    );
  }
  if (!routersQuery.data || !stateQuery.data || permissionPending) return null;
  return (
    <RouterPage
      router={null}
      routers={routersQuery.data}
      state={stateQuery.data}
      canUpdate
    />
  );
}
