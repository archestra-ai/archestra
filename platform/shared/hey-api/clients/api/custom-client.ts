import { DEFAULT_INTERNAL_API_BASE_URL } from "../../../consts";
import type { CreateClientConfig } from "./client.gen";
import { createQuerySerializer } from "./client/utils.gen";

/**
 * Custom query serializer that uses comma-separated arrays instead of repeated params.
 * Backend expects: agentTypes=llm_proxy,profile
 * NOT: agentTypes=llm_proxy&agentTypes=profile
 */
const querySerializer = createQuerySerializer({
  allowReserved: false,
  array: {
    explode: false, // Use comma-separated format: name=a,b,c
    style: "form",
  },
  object: {
    explode: true,
    style: "deepObject",
  },
});

/**
 * - In the browser: relative URLs (e.g. /api/agents), answered by the server
 *   that served the page.
 * - On a server (the backend's own scripts and tests): the absolute URL from
 *   ARCHESTRA_INTERNAL_API_BASE_URL.
 */
export const createClientConfig: CreateClientConfig = (config) => {
  const isServer = typeof window === "undefined";

  const backendUrl = isServer
    ? process.env.ARCHESTRA_INTERNAL_API_BASE_URL ||
      DEFAULT_INTERNAL_API_BASE_URL
    : "";

  return {
    ...config,
    baseUrl: backendUrl,
    credentials: "include",
    // Set to false to let React Query handle errors gracefully instead of throwing exceptions
    // that crash the app (especially important for 403 errors during auth checks)
    throwOnError: false,
    querySerializer,
  };
};
