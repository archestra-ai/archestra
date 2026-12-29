import type { archestraApiTypes } from "@archestra/shared";

export type Agent = archestraApiTypes.GetAgentResponses["200"];
type CreateBody = archestraApiTypes.CreateAgentData["body"];
export type AgentRuntime = NonNullable<CreateBody["runtime"]>;
