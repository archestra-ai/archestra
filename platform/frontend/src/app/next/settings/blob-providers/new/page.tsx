"use client";

import { useBlobProviders } from "@/lib/blob-provider.query";
import { BlobProviderPage } from "../_parts/blob-provider-page";

/** /next: a new blob provider, on the provider's own page. */
export default function NewBlobProviderPage() {
  const { data: providers = [] } = useBlobProviders();
  return <BlobProviderPage providers={providers} />;
}
