"use client";

import { KeyRound } from "lucide-react";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { useParams } from "@/lib/navigation";
import { useOauthClient } from "@/lib/oauth-clients.query";
import { OAUTH_CLIENTS_HREF } from "../_parts/links";
import { OAuthClientPage } from "../_parts/oauth-client-page";

/** /next: one page to read and edit an OAuth client. */
export default function OauthClientDetailPage() {
  const { id } = useParams<{ id: string }>();
  const query = useOauthClient(id);
  if (query.isPending && query.fetchStatus !== "idle") return null;
  if (query.data)
    return <OAuthClientPage key={query.data.id} client={query.data} />;
  return (
    <>
      <PageBar back={{ label: "OAuth clients", href: OAUTH_CLIENTS_HREF }} />
      <div className={PAGE_COLUMN_CLASS}>
        {query.isError ? (
          <LoadError
            title="Couldn't load this OAuth client"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : (
          <EmptyCard
            icon={KeyRound}
            title="This OAuth client no longer exists"
            description="It was deleted, or the link is wrong."
          />
        )}
      </div>
    </>
  );
}
