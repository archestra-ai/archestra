import { ANTIGRAVITY_MARK, CLIENT_FILTER_OPTIONS } from "@archestra/shared";
import { ClientIcon } from "@/components/provider-icon";

/** Canonical colorful client mark used across every Plugin surface. */
export function PluginClientIcon({
  clientType,
  size = 16,
}: {
  clientType: string;
  size?: number;
}) {
  const client =
    clientType === "antigravity"
      ? ANTIGRAVITY
      : CLIENT_FILTER_OPTIONS.find((option) => option.value === clientType);
  return client ? <ClientIcon client={client} size={size} /> : null;
}

/** Its models do not go through the LLM proxy, so no log filter names it. */
const ANTIGRAVITY = {
  label: "Antigravity",
  provider: "gemini",
  mark: ANTIGRAVITY_MARK,
} as const;
