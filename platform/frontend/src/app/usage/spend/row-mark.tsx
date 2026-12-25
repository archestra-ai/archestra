"use client";
import {
  CLIENT_FILTER_OPTIONS,
  type SupportedProvider,
  SupportedProviders,
} from "@archestra/shared";
import { useMemo } from "react";
import { AgentIcon } from "@/components/agent-icon";
import { ClientIcon, ProviderIcon } from "@/components/provider-icon";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { useAllMatchingProfiles } from "@/lib/agent.query";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useLlmModels } from "@/lib/llm-models.query";

/** What stands for a row beside its name, in place of the colour swatch. */
export type RowMark =
  | { type: "person"; name: string; image?: string | null }
  | { type: "provider"; provider: SupportedProvider }
  | { type: "client"; client: (typeof CLIENT_FILTER_OPTIONS)[number] }
  | {
      type: "agent";
      icon?: string | null;
      fallback: "agent" | "llm_proxy" | "mcp_gateway";
    };

/**
 * The known client a row stands for, by its id or else its name. One with no
 * logo of its own gets the default agent icon.
 */
function clientMark(row: { key: string; label: string }): RowMark {
  const id = row.key.replace(/^client:(name:)?/, "").toLowerCase();
  const client = CLIENT_FILTER_OPTIONS.find(
    (option) =>
      option.value === id ||
      option.label.toLowerCase() === row.label.toLowerCase(),
  );
  return client
    ? { type: "client", client }
    : { type: "agent", icon: null, fallback: "agent" };
}

const isProvider = (value: string): value is SupportedProvider =>
  (SupportedProviders as readonly string[]).includes(value);

// Keys that stand for "nobody", which get no avatar.
const NO_PERSON = new Set(["?", "none", "unattributed", "__unattributed__"]);

/**
 * Resolves the mark of a row for the dimension the table is grouped by:
 * a person's avatar, a model's or provider's logo, an agent's icon. Rows it
 * cannot resolve keep their colour swatch, as do dimensions with no logo.
 */
export function useRowMarks(
  group: string | undefined,
): (row: { key: string; label: string }) => RowMark | undefined {
  // Optional chaining: these load lazily and may have nothing yet.
  const session = useSession()?.data;
  const canReadModels = useHasPermissions({ llmModel: ["read"] })?.data;
  const canReadAgents = useHasPermissions({ agent: ["read"] })?.data;
  const models = useLlmModels({ enabled: group === "model" && canReadModels });
  const agents = useAllMatchingProfiles(
    { agentTypes: ["agent", "profile", "mcp_gateway"] },
    { enabled: group === "agent" && canReadAgents },
  );

  return useMemo(() => {
    if (group === "provider")
      return (row) =>
        isProvider(row.key)
          ? { type: "provider", provider: row.key }
          : undefined;
    if (group === "person") {
      const self = session?.user;
      return (row) =>
        NO_PERSON.has(row.key)
          ? undefined
          : {
              type: "person",
              name: row.label,
              image: self?.id === row.key ? self.image : null,
            };
    }
    if (group === "model") {
      const providers = new Map(
        (models.data ?? []).map((model) => [model.id, model.provider]),
      );
      return (row) => {
        const provider = providers.get(row.key);
        return provider ? { type: "provider", provider } : undefined;
      };
    }
    if (group === "client") return clientMark;
    if (group === "agent") {
      const byId = new Map(
        (agents.data ?? []).map((agent) => [agent.id, agent]),
      );
      return (row) => {
        // External clients have no agent behind them, only a logo.
        if (row.key.startsWith("client:")) return clientMark(row);
        if (!agents.data) return undefined;
        const agent = byId.get(row.key.replace(/^agent:/, ""));
        return {
          type: "agent",
          icon: agent?.icon,
          fallback:
            agent?.agentType === "mcp_gateway"
              ? "mcp_gateway"
              : agent?.agentType === "profile"
                ? "llm_proxy"
                : "agent",
        };
      };
    }
    return () => undefined;
  }, [group, session?.user, models.data, agents.data]);
}

const initialsOf = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase() || "?";

/** Dimensions whose rows can carry a mark. */
export const MARKED_DIMS = new Set([
  "person",
  "provider",
  "model",
  "client",
  "agent",
]);

/**
 * A row's mark at swatch scale; `sm` for the smaller text of split rows and
 * column headers.
 */
export function RowMarkIcon({
  mark,
  size = "md",
}: {
  mark: RowMark;
  size?: "sm" | "md";
}) {
  const px = size === "sm" ? 13 : 16;
  if (mark.type === "provider")
    return <ProviderIcon provider={mark.provider} size={px} />;
  if (mark.type === "client")
    return <ClientIcon client={mark.client} size={px} />;
  if (mark.type === "agent")
    return (
      <AgentIcon icon={mark.icon} size={px} fallbackType={mark.fallback} />
    );
  return (
    <Avatar className={size === "sm" ? "size-4" : "size-5"}>
      {mark.image && <AvatarImage src={mark.image} alt={mark.name} />}
      <AvatarFallback className={size === "sm" ? "text-[7px]" : "text-[9px]"}>
        {initialsOf(mark.name)}
      </AvatarFallback>
    </Avatar>
  );
}
