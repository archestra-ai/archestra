"use client";

import { Lock, RefreshCw, TriangleAlert } from "lucide-react";

import { Button } from "@/components/kit/button";
import { EmptyCard } from "@/components/kit/empty-card";
import { Notice } from "@/components/kit/notice";
import { getApiRefusal, getServerExplanation } from "@/lib/utils/api";

const CONNECTION_HINT = "Check your internet connection and try again.";
const FORBIDDEN = "You don't have access to this. Ask an admin if you need it.";
const SIGNED_OUT = "Your session ended. Sign in again to continue.";

/**
 * Something failed to load. Keeps a failed fetch from reading as an empty
 * list. Pass the query's `error` so a refusal doesn't blame the connection:
 * a 403 says the reader lacks access (no Retry, since retrying can't fix it),
 * a 401 asks them to sign in again, and any other answer from the server
 * shows the server's own explanation. Only a request that got no answer gets
 * the connection hint.
 *
 * `page` (default) fills a list or page as an `EmptyCard`; `inline` is a
 * `Notice`, for inside a picker or a card.
 */
export function LoadError({
  title,
  description,
  error,
  onRetry,
  variant = "page",
}: {
  title: string;
  description?: string;
  error?: unknown;
  onRetry: () => void;
  variant?: "page" | "inline";
}) {
  const refusal = getApiRefusal(error);
  const text =
    refusal === "forbidden"
      ? FORBIDDEN
      : refusal === "signed-out"
        ? SIGNED_OUT
        : (description ?? getServerExplanation(error) ?? CONNECTION_HINT);
  const retry =
    refusal === "forbidden" ? undefined : (
      <Button
        type="button"
        size={variant === "inline" ? "sm" : "md"}
        onClick={onRetry}
      >
        <RefreshCw aria-hidden />
        Retry
      </Button>
    );
  if (variant === "inline")
    return (
      <Notice tone="error" title={title} action={retry}>
        {text}
      </Notice>
    );
  return (
    <EmptyCard
      icon={refusal === "forbidden" ? Lock : TriangleAlert}
      title={title}
      description={text}
      action={retry}
    />
  );
}
