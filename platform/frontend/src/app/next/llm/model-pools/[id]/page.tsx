"use client";

import { Layers } from "lucide-react";
import { Button } from "@/components/kit/button";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS } from "@/components/kit/page-header";
import Link from "@/components/link";
import { useModelPools } from "@/lib/model-pools.query";
import { useParams } from "@/lib/navigation";
import { POOLS_HREF } from "../_parts/pool-links";
import { PoolPage } from "../_parts/pool-page";

/**
 * /next: one page to read and edit a model pool. There is no single-pool
 * route, so the page finds the pool in the list, which refetches every few
 * seconds for cooldowns.
 */
export default function ModelPoolDetailPage() {
  const { id } = useParams<{ id: string }>();
  const query = useModelPools({ refetchInterval: 5_000, toastOnError: false });
  const pool = query.data?.find((each) => each.id === id);
  if (query.isPending) return null;
  if (query.isLoadingError) {
    return (
      <div className={PAGE_COLUMN_CLASS}>
        <LoadError
          title="Couldn't load this model pool"
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </div>
    );
  }
  if (!pool) {
    // A pool just created shows up once the list refetches.
    if (query.isFetching) return null;
    return (
      <div className={PAGE_COLUMN_CLASS}>
        <EmptyCard
          icon={Layers}
          title="This pool no longer exists"
          description="It was deleted, or the link is wrong."
          action={
            <Button asChild>
              <Link href={POOLS_HREF}>Back to Model Pools</Link>
            </Button>
          }
        />
      </div>
    );
  }
  return <PoolPage key={pool.id} pool={pool} />;
}
