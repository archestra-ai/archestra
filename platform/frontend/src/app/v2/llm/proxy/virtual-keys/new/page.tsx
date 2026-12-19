"use client";

import { VirtualKeyPage } from "@/app/v2/llm/proxy/virtual-keys/_parts/virtual-key-page";
import { useSearchParams } from "@/lib/navigation";

/** v2: a new virtual key on the key's own page. `?type=passthrough` for one. */
export default function NewVirtualKeyPage() {
  const searchParams = useSearchParams();
  const keyType =
    searchParams.get("type") === "passthrough" ? "passthrough" : "standard";
  return <VirtualKeyPage key={keyType} keyType={keyType} />;
}
