"use client";

import {
  type AgentScope,
  type AgentType,
  type archestraApiTypes,
  BLOCKED_PASSTHROUGH_HEADERS,
  BUILT_IN_AGENT_DEFAULT_SYSTEM_PROMPTS,
  DEFAULT_AGENT_SYSTEM_PROMPT,
  DocsPage,
  E2eTestId,
  type GitHubActionsAccess,
  getAgentRuntimeModelCompatibility,
  getAgentRuntimeProviderCompatibility,
  getDocsUrl,
  getResourceForAgentType,
  grantsAudience,
  HEADER_NAME_REGEX,
  HEADER_NAME_VALIDATION_MESSAGE,
  isCodexRuntimeCommand,
  isCopilotRuntimeCommand,
  isSupportedProvider,
  MAX_PASSTHROUGH_HEADERS,
  MAX_SUGGESTED_PROMPT_TEXT_LENGTH,
  MAX_SUGGESTED_PROMPT_TITLE_LENGTH,
  MAX_SUGGESTED_PROMPTS,
  providerSupportsChat,
  resolveAgentCatalogId,
  resolveEffectiveSubagentLoadBalancingConfig,
  runtimeRequestsClaudeSubscription,
  runtimeSupportsClaudeSubscription,
  SUBAGENT_LOAD_BALANCING_MAX_WEIGHT,
  SUBAGENT_LOAD_BALANCING_MIN_WEIGHT,
  SUBSCRIPTION_CREDENTIALS,
  type SubagentLoadBalancingConfig,
  type SupportedProvider,
  SupportedProviders,
  startingClaudeAuthentication,
  withClaudeAccountItRuns,
} from "@archestra/shared";
import {
  AlertTriangle,
  Bot,
  ChevronRight,
  Globe,
  InfoIcon,
  Loader2,
  Lock,
  Minus,
  Plus,
  RotateCcw,
  X,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import {
  type AccountOption,
  AccountSectionError,
  type AccountWay,
  type AgentAccountLock,
  AgentAccountOptions,
  accountWays,
  accountWaysMeaning,
  lockToWay,
  toggleAccountWay,
} from "@/components/agent-account-ways-field";
import {
  AgentActivationSkillsEditor,
  type AgentActivationSkillsEditorRef,
} from "@/components/agent-activation-skills-editor";
import { AgentActivationSkillsTable } from "@/components/agent-activation-skills-table";
import { AgentChatAppsEditor } from "@/components/agent-chat-apps";
import {
  AgentHooksEditor,
  type AgentHooksEditorRef,
} from "@/components/agent-hooks-editor";
import type { AgentIconVariant } from "@/components/agent-icon";
import { AgentIcon } from "@/components/agent-icon";
import {
  type AgentIdentityBindingDrafts,
  AgentIdentityBindingsField,
  agentIdentityBindingsToSave,
  hasAgentIdentityProviders,
} from "@/components/agent-identity-bindings-field";
import {
  type ProfileLabel,
  ProfileLabels,
  type ProfileLabelsRef,
} from "@/components/agent-labels";
import { AgentNetworkPolicyField } from "@/components/agent-network-policy-field";
import {
  AgentChannelHowItWorks,
  AgentOtherTaskSources,
} from "@/components/agent-other-task-sources";
import { useAgentCatalogImages } from "@/components/agent-pages/agent-catalog";
import {
  type AgentRuntimeConfig,
  AgentRuntimeFields,
  type AgentRuntimeOptionDraft,
  AgentRuntimeOptionsFields,
  isClaudeCodeRuntimeConfig,
  runtimeOptionNameError,
  RuntimeSettingsNotice,
  supportsClaudeCodeSubscription as runtimeSupportsClaudeCodeSubscription,
} from "@/components/agent-runtime-fields";
import { AgentRuntimeHowItWorks } from "@/components/agent-runtime-how-it-works";
import { AgentRuntimeNodePoolField } from "@/components/agent-runtime-node-pool-field";
import { AgentRuntimePicker } from "@/components/agent-runtime-picker";
import { AgentRuntimeToolSources } from "@/components/agent-runtime-tool-sources";
import { AgentSelector } from "@/components/agent-selector";
import {
  AgentSkillsEditor,
  type EditableSkill,
} from "@/components/agent-skills-editor";
import type { GatewayLike } from "@/components/agent-skills-editor.utils";
import { AgentSubagentLoadingSetting } from "@/components/agent-subagent-loading-setting";
import { AgentToolBehaviorSettings } from "@/components/agent-tool-behavior-settings";
import {
  AgentToolExclusionsEditor,
  type AgentToolExclusionsEditorRef,
} from "@/components/agent-tool-exclusions-editor";
import {
  AgentToolsEditor,
  type AgentToolsEditorRef,
  type McpEnvConflict,
} from "@/components/agent-tools-editor";
import { AutoRoutedModelTrigger } from "@/components/auto-routed-model-trigger";
import { AvailableSkillsDialog } from "@/components/available-skills-dialog";
import { BetaBadge } from "@/components/beta-badge";
import { ModelSelector } from "@/components/chat/model-selector";
import { AgentRuntimeChip } from "@/components/chat/runtime-capable-indicator";
import { ClaudeCodeInferenceSettings } from "@/components/claude-code-inference-settings";
import { noCompanyConnection } from "@/components/claude-connection-pickers.utils";
import {
  type CompanyAccountChange,
  CompanyAccountFields,
} from "@/components/company-account-fields";
import { EnvironmentSelector } from "@/components/environment-selector";
import { ExternalDocsLink } from "@/components/external-docs-link";
import {
  GatewayMcpSkillsEditor,
  mcpSkillFromKey,
  mcpSkillKey,
} from "@/components/gateway-mcp-skills-editor";
import {
  GitHubActionsAccessSection,
  gitHubActionsAccessError,
} from "@/components/github-actions-access-section";
import { IdentityFields } from "@/components/identity-fields";
import { IdentityProviderSelect } from "@/components/identity-provider-select";
import {
  type InitialPermissionGrant,
  InitialResourcePermissions,
} from "@/components/initial-resource-permissions";
import {
  type KnowledgeSourceOption,
  KnowledgeSourcesEditor,
} from "@/components/knowledge-sources-editor";
import Link from "@/components/link";
import { LlmProviderApiKeyDropdown } from "@/components/llm-provider-api-key-dropdown";
import { McpConflictServerList } from "@/components/mcp-conflict-server-list";
import { PageHeaderBanner } from "@/components/page-header-banner";
import {
  CLAUDE_SUBSCRIPTION_CARD,
  companyAccountName,
  companyApiKeyCard,
  copilotAccountsFor,
  copilotPlansAfterClick,
  copilotPlansOpen,
  enterprisePlanCard,
  LOCKED_IN,
  namedEnterprisePlanCard,
  personalSubscriptionCard,
  planModelsAfterClick,
  runtimeCallsProvider,
  runtimeCompanyProviderFits,
  runtimeModelFits,
  runtimeSubscriptionKind,
  withPlanModel,
  withPlanModels,
} from "@/components/runtime-account-cards";
import { SettingIcon } from "@/components/setting-icon";
import {
  SettingsSection,
  SettingsSectionGroup,
} from "@/components/settings-section";
import { SkillAccessModeEditor } from "@/components/skill-access-mode-editor";
import { SubagentLoadBalancingSection } from "@/components/subagent-load-balancing-section";
import { SystemPromptEditor } from "@/components/system-prompt-editor";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AssignmentCombobox,
  type AssignmentComboboxItem,
} from "@/components/ui/assignment-combobox";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { ExpandableText } from "@/components/ui/expandable-text";
import { FieldDescription } from "@/components/ui/field-description";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { hasUnsavedChanges } from "@/components/unsaved-changes-guard-utils";
import { useLlmProviderApiKeyCreateDialog } from "@/components/use-llm-provider-api-key-create-dialog";
import {
  useA2aRemoteAgents,
  useAgentA2aDelegations,
  useSyncAgentA2aDelegations,
} from "@/lib/a2a-remote-agents.query";
import {
  useAgentIdentityBindings,
  useReplaceAgentIdentityBindings,
} from "@/lib/agent-identity-bindings.query";
import {
  useAgentKnowledgeSourceExclusions,
  useUpdateAgentKnowledgeSourceExclusions,
} from "@/lib/agent-knowledge-source-exclusions.query";
import { useAgentOptionsByIds } from "@/lib/agent-options.query";
import { useAgentRuntimePermissions } from "@/lib/agent-runtime-templates.query";
import { useAgentRuntimePreflight } from "@/lib/agent-runtime.query";
import {
  useAgentSkillExclusions,
  useAgentSkills,
  useUpdateAgentSkillExclusions,
  useUpdateAgentSkills,
} from "@/lib/agent-skills.query";
import {
  useAgentSubagentExclusions,
  useUpdateAgentSubagentExclusions,
} from "@/lib/agent-subagent-exclusions.query";
import type { AgentToolExclusions } from "@/lib/agent-tool-exclusions.query";
import {
  useAgentDelegations,
  useSyncAgentDelegations,
} from "@/lib/agent-tools.query";
import {
  useCreateProfile,
  useDeleteProfile,
  useProfile,
  useUpdateProfile,
} from "@/lib/agent.query";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useIdentityProviders } from "@/lib/auth/identity-provider-read.query";
import { useChatProfileMcpTools } from "@/lib/chat/chat.query";
import { useFeature } from "@/lib/config/config.query";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import { useEnvironments } from "@/lib/environment.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useDebouncedValue } from "@/lib/hooks/use-debounced-value";
import { useDefaultEnvironmentSeed } from "@/lib/hooks/use-default-environment-seed";
import { useOrganizationDefaultModel } from "@/lib/hooks/use-organization-default-model";
import {
  useConnectors,
  useConnectorsByIds,
} from "@/lib/knowledge/connector.query";
import {
  useIsKnowledgeBaseConfigured,
  useKnowledgeBases,
  useKnowledgeBasesByIds,
} from "@/lib/knowledge/knowledge-base.query";
import { isPersonalSubscription } from "@/lib/llm-key-subscription";
import { type LlmModel, useLlmModelsByProvider } from "@/lib/llm-models.query";
import { useAvailableLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useAvailableModelPools } from "@/lib/model-pools.query";
import { isOrganizationSubscription } from "@/lib/organization-subscription";
import { useSkillsPaginated } from "@/lib/skills/skill.query";
import { isReportedApiError } from "@/lib/utils/api";
import { mergeById } from "@/lib/utils/merge-by-id";
import { cn } from "@/lib/utils/tailwind";
import { AccessModeCards, accessModeCountStat } from "./access-mode-cards";
import { useAgentEnvironmentConflicts } from "./agent-environment-conflicts";
import {
  accountPairToSave,
  excludedSourcesSummary,
  getDescriptionPlaceholder,
  getNamePlaceholder,
  normalizeSuggestedPrompts,
  pickConnectionModel,
  shouldOfferAppCatalogs,
  shouldShowDescriptionField,
} from "./agent-form.utils";

type Agent = archestraApiTypes.GetAgentResponses["200"];
type AgentOption =
  archestraApiTypes.GetAgentOptionsResponses["200"]["data"][number];
type ToolExposureMode = Agent["toolExposureMode"];
type MissingCredentialBehavior = Agent["missingCredentialBehavior"];
type AgentNetworkPolicy = NonNullable<Agent["networkPolicy"]>;
type RuntimePayload = NonNullable<
  archestraApiTypes.UpdateAgentData["body"]["runtime"]
>;
type A2aRemoteAgent =
  archestraApiTypes.ListA2aRemoteAgentsResponses["200"][number];
type A2aDelegation =
  archestraApiTypes.GetAgentA2aDelegationsResponses["200"][number];
type A2aSubagentTarget = {
  connectionId: string;
  name: string;
  description?: string;
  enabled: boolean;
};

/** The API caps `limit` at 100, which is as much as the skill picker can load. */
const SKILL_PICKER_PAGE_SIZE = 100;

/**
 * The skill catalog page plus the rows the assignment API returned, deduped by
 * id with the catalog winning (it is the fresher read of the two).
 *
 * The second source exists because the first is capped: a configured skill
 * beyond the first page is not in the catalog page, and rendering the picker
 * from that page alone would silently hide it.
 */
function mergeSkillsById(
  ...sources: Array<readonly EditableSkill[] | undefined>
): EditableSkill[] {
  const byId = new Map<string, EditableSkill>();
  for (const source of sources) {
    for (const skill of source ?? []) {
      if (!byId.has(skill.id)) byId.set(skill.id, skill);
    }
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Remembers the row behind every id in `selectedIds`, for as long as it stays
 * selected, drawing from whatever `sources` currently hold it.
 *
 * The picker's rows are one catalog page plus the hits for the query being
 * typed, so a skill selected from one search belongs to neither once the query
 * changes. Its chip would disappear while its id stayed selected and was still
 * submitted on save — a published skill an admin can neither see nor remove.
 * The last source in the merge, so a fresher row always wins.
 *
 * Returns a stable array: it is a `useMemo` input, and a new identity per
 * render would defeat the memo it feeds.
 */
function useRememberedSkills(
  selectedIds: string[],
  sources: Array<readonly EditableSkill[] | undefined>,
): EditableSkill[] {
  const remembered = useRef(new Map<string, EditableSkill>());
  const snapshot = useRef<EditableSkill[]>([]);
  const selected = new Set(selectedIds);

  let changed = false;
  for (const source of sources) {
    for (const skill of source ?? []) {
      if (!selected.has(skill.id)) continue;
      if (remembered.current.get(skill.id) === skill) continue;
      remembered.current.set(skill.id, skill);
      changed = true;
    }
  }
  // Deselecting has to drop the row too, or an id removed and re-added would
  // resurrect a stale copy of it.
  for (const id of remembered.current.keys()) {
    if (selected.has(id)) continue;
    remembered.current.delete(id);
    changed = true;
  }
  if (changed) snapshot.current = [...remembered.current.values()];
  return snapshot.current;
}

// Component to display tools for a specific agent
function AgentToolsList({ agentId }: { agentId: string }) {
  const { data: tools = [], isLoading } = useChatProfileMcpTools(agentId);
  const [expanded, setExpanded] = useState(false);

  if (isLoading) {
    return (
      <p className="text-xs text-muted-foreground">
        <span>Loading tools...</span>
      </p>
    );
  }

  if (tools.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        <span>No tools available</span>
      </p>
    );
  }

  return (
    <Collapsible
      open={expanded}
      onOpenChange={setExpanded}
      className="flex min-h-0 flex-col"
    >
      <CollapsibleTrigger asChild>
        <UnstyledButton className="group flex w-full shrink-0 items-center justify-between gap-2 rounded-md py-0.5 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
          <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <ChevronRight
              className={cn(
                "size-3.5 text-muted-foreground transition-transform duration-150 group-hover:text-foreground",
                expanded && "rotate-90",
              )}
              aria-hidden="true"
            />
            <span>Available tools</span>
          </span>
          <span className="text-xs tabular-nums text-muted-foreground">
            {tools.length}
          </span>
        </UnstyledButton>
      </CollapsibleTrigger>
      <CollapsibleContent className="min-h-0">
        <div className="mt-2.5 flex max-h-[200px] flex-wrap gap-1 overflow-y-auto">
          {tools.map((tool) => (
            <span
              key={tool.name}
              className="inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 text-xs"
            >
              {tool.name}
            </span>
          ))}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * Load balancing weight controls shown inside a runtime `SubagentPill` popover
 * when Weighted delegation is active.
 */
function SubagentWeightSection({
  agentName,
  noun = "subagent",
  weight,
  sharePercent,
  readOnly,
  onWeightChange,
}: {
  agentName: string;
  noun?: "subagent" | "agent";
  weight: number;
  sharePercent: number;
  readOnly: boolean;
  onWeightChange: (rawValue: string) => void;
}) {
  const inputId = useId();
  const [draft, setDraft] = useState(() => String(weight));

  useEffect(() => {
    setDraft(String(weight));
  }, [weight]);

  const commitNumber = (next: number) => {
    const clamped = Math.max(
      SUBAGENT_LOAD_BALANCING_MIN_WEIGHT,
      Math.min(SUBAGENT_LOAD_BALANCING_MAX_WEIGHT, next),
    );
    setDraft(String(clamped));
    if (clamped !== weight) {
      onWeightChange(String(clamped));
    }
  };

  const handleDraftChange = (raw: string) => {
    setDraft(raw);
    const trimmed = raw.trim();
    if (!trimmed) return;
    const parsed = Number.parseInt(trimmed, 10);
    if (
      !Number.isNaN(parsed) &&
      parsed >= SUBAGENT_LOAD_BALANCING_MIN_WEIGHT &&
      parsed <= SUBAGENT_LOAD_BALANCING_MAX_WEIGHT
    ) {
      onWeightChange(String(parsed));
    }
  };

  const handleBlur = () => {
    const trimmed = draft.trim();
    const parsed = Number.parseInt(trimmed, 10);
    if (!trimmed || Number.isNaN(parsed)) {
      setDraft(String(weight));
      return;
    }
    commitNumber(parsed);
  };

  return (
    <div className="shrink-0 space-y-3 border-b p-4">
      <div className="flex items-center justify-between gap-3">
        {readOnly ? (
          <>
            <span className="shrink-0 text-sm font-medium text-foreground">
              Load balancing weight
            </span>
            <span className="text-sm font-medium tabular-nums text-foreground">
              {weight}
            </span>
          </>
        ) : (
          <>
            <Label
              htmlFor={inputId}
              className="shrink-0 text-sm font-medium text-foreground"
            >
              Load balancing weight
            </Label>
            <div className="inline-flex items-center divide-x divide-border/70 overflow-hidden rounded-md border border-border bg-background transition-[border-color,box-shadow] has-[:focus-visible]:border-ring has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/50 dark:bg-muted/30">
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="rounded-none text-muted-foreground hover:text-foreground focus-visible:ring-0"
                disabled={weight <= SUBAGENT_LOAD_BALANCING_MIN_WEIGHT}
                onClick={() => commitNumber(weight - 1)}
                aria-label={`Decrease weight for ${agentName}`}
              >
                <Minus className="size-3.5" />
              </Button>
              <Input
                id={inputId}
                type="number"
                inputMode="numeric"
                min={SUBAGENT_LOAD_BALANCING_MIN_WEIGHT}
                max={SUBAGENT_LOAD_BALANCING_MAX_WEIGHT}
                aria-label={`Weight for ${agentName}`}
                value={draft}
                onChange={(event) => handleDraftChange(event.target.value)}
                onBlur={handleBlur}
                className="h-7 w-12 rounded-none border-0 bg-transparent px-1 text-center text-sm font-medium tabular-nums shadow-none focus-visible:ring-0 dark:bg-transparent [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="rounded-none text-muted-foreground hover:text-foreground focus-visible:ring-0"
                disabled={weight >= SUBAGENT_LOAD_BALANCING_MAX_WEIGHT}
                onClick={() => commitNumber(weight + 1)}
                aria-label={`Increase weight for ${agentName}`}
              >
                <Plus className="size-3.5" />
              </Button>
            </div>
          </>
        )}
      </div>

      <div className="relative overflow-hidden rounded-md border border-border/60 bg-muted/25 px-3 py-2">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-0 bg-primary/[0.08] transition-[width] duration-200 ease-out"
          style={{ width: `${sharePercent}%` }}
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-primary/15"
        >
          <div
            className="h-full bg-primary transition-[width] duration-200 ease-out"
            style={{ width: `${sharePercent}%` }}
          />
        </div>
        <p className="relative text-xs leading-snug text-muted-foreground">
          <span className="font-semibold tabular-nums text-foreground">
            {sharePercent}%
          </span>{" "}
          {`of runs will be delegated to this ${noun}.`}
        </p>
      </div>
    </div>
  );
}

// Single subagent pill with popover
interface SubagentPillProps {
  agent: AgentOption;
  isSelected: boolean;
  onToggle: (agentId: string) => void;
  readOnly?: boolean;
  // "delegate" pills read as an active delegation target (green); "exclude"
  // pills read as a target removed from the Auto surface (red).
  tone?: "delegate" | "exclude";
  noun?: "subagent" | "agent";
  /** Weight & traffic share shown via top progress hairline and edited inside the popover. */
  weight?: number;
  sharePercent?: number;
  onWeightChange?: (rawValue: string) => void;
}

function SubagentPill({
  agent,
  isSelected,
  onToggle,
  readOnly = false,
  tone = "delegate",
  noun = "subagent",
  weight,
  sharePercent,
  onWeightChange,
}: SubagentPillProps) {
  const [open, setOpen] = useState(false);
  const showWeight =
    weight !== undefined &&
    sharePercent !== undefined &&
    Boolean(agent.runtime) &&
    tone === "delegate";

  return (
    <Popover open={open} onOpenChange={setOpen} modal>
      <div className="relative flex items-center">
        {showWeight && (
          <div
            role="progressbar"
            aria-label={`Traffic share for ${agent.name}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={sharePercent}
            className="pointer-events-none absolute inset-x-[1px] top-0 z-10 h-[2px] overflow-hidden rounded-t-[5px] bg-primary/15"
          >
            <span
              className="block h-full bg-primary transition-[width] duration-150"
              style={{ width: `${sharePercent}%` }}
            />
          </div>
        )}
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            size="sm"
            title={
              showWeight
                ? `Weight ${weight} (${sharePercent}% of runs)`
                : undefined
            }
            className={cn(
              "group max-w-[280px] text-xs",
              !readOnly && "rounded-r-none border-r-0",
              !isSelected && "border-dashed opacity-50",
            )}
          >
            {isSelected && (
              <span
                className={cn(
                  "h-2 w-2 rounded-full shrink-0",
                  tone === "exclude" ? "bg-red-500" : "bg-green-500",
                )}
              />
            )}
            <AgentIcon
              icon={agent.icon}
              size={14}
              fallbackType="agent"
              className="shrink-0"
            />
            <span className="font-medium truncate">{agent.name}</span>
            {agent.runtime ? (
              <AgentRuntimeChip runtime={agent.runtime} appearance="icon" />
            ) : (
              <span className="rounded border px-1 text-[9px] uppercase tracking-wide text-muted-foreground">
                Local
              </span>
            )}
          </Button>
        </PopoverTrigger>
        {!readOnly && (
          <Button
            variant="outline"
            size="icon-sm"
            className="rounded-l-none text-muted-foreground hover:text-destructive"
            onClick={() => onToggle(agent.id)}
            aria-label={
              tone === "exclude"
                ? `Include agent ${agent.name} again`
                : `Remove agent ${agent.name}`
            }
          >
            <X className="h-3 w-3" />
          </Button>
        )}
      </div>
      <PopoverContent
        className="flex max-h-(--radix-popover-content-available-height) w-[350px] flex-col overflow-hidden p-0"
        side="bottom"
        align="start"
        sideOffset={8}
        collisionPadding={16}
        avoidCollisions
      >
        <div className="flex shrink-0 items-start justify-between gap-2 border-b p-4">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-1.5 min-w-0">
              <h4 className="font-semibold truncate">{agent.name}</h4>
              {agent.runtime && (
                <AgentRuntimeChip
                  runtime={agent.runtime}
                  appearance="icon-link"
                />
              )}
            </div>
            {agent.description && (
              <ExpandableText
                text={agent.description}
                maxLines={2}
                className="text-sm text-muted-foreground mt-1"
              />
            )}
          </div>
          <Button
            variant="ghost"
            size="icon-xs"
            className="shrink-0"
            onClick={() => setOpen(false)}
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        {showWeight && onWeightChange && (
          <SubagentWeightSection
            agentName={agent.name}
            noun={noun}
            weight={weight}
            sharePercent={sharePercent}
            readOnly={readOnly}
            onWeightChange={onWeightChange}
          />
        )}

        <div className="flex min-h-0 flex-1 flex-col p-4">
          <AgentToolsList agentId={agent.id} />
        </div>
      </PopoverContent>
    </Popover>
  );
}

// Stands in for a just-picked subagent until its name loads.
function PendingSubagentPill() {
  return (
    <output
      aria-label="Loading subagent"
      className="flex h-8 w-32 items-center gap-2 rounded-md border border-dashed px-3 text-xs text-muted-foreground"
    >
      <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
      <Skeleton className="h-3 flex-1" />
    </output>
  );
}

// Component to display and edit local delegation targets.
interface SubagentsEditorProps {
  agentId?: string;
  readOnly: boolean;
  localMode: "all" | "selected";
  canReadAgents: boolean;
  selectedAgentIds: string[];
  onSelectionChange: (ids: string[]) => void;
  disabledAgentIds: string[];
  onDisabledSelectionChange: (ids: string[]) => void;
  emptyDescription?: string;
  /**
   * What the picked agents are called: subagents of an agent, or plain
   * agents on a gateway, whose clients call them.
   */
  noun?: "subagent" | "agent";
  /** Show top share bars on assigned runtime pills and weight controls in their popovers when Weighted round robin is active. */
  weightedMode?: boolean;
  weights?: Record<string, number>;
  onWeightChange?: (agentId: string, rawValue: string) => void;
}

function SubagentsEditor({
  agentId,
  readOnly,
  localMode,
  canReadAgents,
  selectedAgentIds,
  onSelectionChange,
  disabledAgentIds,
  onDisabledSelectionChange,
  emptyDescription = "Every task is handled here, with nothing handed on.",
  noun = "subagent",
  weightedMode = false,
  weights,
  onWeightChange,
}: SubagentsEditorProps) {
  const [showAllPills, setShowAllPills] = useState(false);
  const selectedIds = localMode === "all" ? disabledAgentIds : selectedAgentIds;
  const showInlineWeights = weightedMode && localMode === "selected";
  // Weighted shares depend on the full assigned runtime pool (matching backend
  // routing), not just the first 20 pills shown by default.
  const lookupIds =
    showInlineWeights || showAllPills ? selectedIds : selectedIds.slice(0, 20);
  // Every pick changes the id list, and so the lookup's key. Without the
  // previous rows the assigned pills would all vanish until it answers.
  const { data: availableAgents = [], isFetching: agentsFetching } =
    useAgentOptionsByIds({
      ids: lookupIds,
      enabled: canReadAgents,
      keepPreviousData: true,
    });
  const agentsById = new Map(availableAgents.map((agent) => [agent.id, agent]));
  const handleSelectionChange = (ids: string[]) => {
    const setIds =
      localMode === "all" ? onDisabledSelectionChange : onSelectionChange;
    setIds(ids);
  };
  const resolvedTargetIds = lookupIds.filter(
    (id) => id !== agentId && (agentsById.has(id) || agentsFetching),
  );
  const visibleTargetIds = showAllPills
    ? resolvedTargetIds
    : resolvedTargetIds.slice(0, 20);
  const runtimeAssignedAgents = showInlineWeights
    ? resolvedTargetIds
        .map((id) => agentsById.get(id))
        .filter((agent): agent is AgentOption => Boolean(agent?.runtime))
    : [];
  const totalRuntimeWeight = runtimeAssignedAgents.reduce(
    (sum, agent) => sum + (weights?.[agent.id] ?? 1),
    0,
  );
  // In pick order, so a new pick holds its place as a loading pill until the
  // lookup names it, and the pills around it do not move.
  const pills = visibleTargetIds.map((id) => {
    const agent = agentsById.get(id);
    if (!agent) return <PendingSubagentPill key={id} />;
    const hasInlineWeight = showInlineWeights && Boolean(agent.runtime);
    const weight = hasInlineWeight ? (weights?.[id] ?? 1) : undefined;
    const sharePercent =
      weight !== undefined
        ? totalRuntimeWeight > 0
          ? Math.round((weight / totalRuntimeWeight) * 100)
          : 0
        : undefined;
    return (
      <SubagentPill
        key={id}
        agent={agent}
        isSelected={true}
        readOnly={readOnly}
        onToggle={() =>
          handleSelectionChange(
            selectedIds.filter((selectedId) => selectedId !== id),
          )
        }
        tone={localMode === "all" ? "exclude" : "delegate"}
        noun={noun}
        weight={weight}
        sharePercent={sharePercent}
        onWeightChange={
          hasInlineWeight
            ? (rawValue) => onWeightChange?.(id, rawValue)
            : undefined
        }
      />
    );
  });
  const hasSelectedTargets = selectedAgentIds.length > 0;

  return (
    <div className="space-y-3">
      <p className="text-sm font-medium">Assigned</p>
      {localMode === "all" ? (
        <div className="rounded-md border bg-muted/20 px-3 py-2.5">
          <div className="flex items-center gap-2">
            <Bot className="h-4 w-4 shrink-0 text-muted-foreground" />
            <span className="text-sm font-medium">All local agents</span>
            <Badge size="xs" variant="outline">
              Local
            </Badge>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            Includes every local agent you can access, and agents created later.
            To leave one out, exclude it.
          </p>
        </div>
      ) : !hasSelectedTargets ? (
        <div className="flex flex-col items-center rounded-md border border-dashed px-4 py-6 text-center">
          <p className="text-sm font-medium">{`No ${noun}s assigned`}</p>
          <p className="text-xs text-muted-foreground">{emptyDescription}</p>
        </div>
      ) : null}

      {localMode === "all" && pills.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted-foreground">
            Excluded from all local agents
          </p>
          <div className="flex flex-wrap gap-2">{pills}</div>
        </div>
      )}

      {localMode === "selected" && pills.length > 0 && (
        <div className="flex flex-wrap gap-2">{pills}</div>
      )}

      {selectedIds.length > 20 && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span>
            {showAllPills
              ? `Showing all ${selectedIds.length} selections.`
              : `Showing 20 of ${selectedIds.length} selections.`}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => setShowAllPills((prev) => !prev)}
          >
            {showAllPills ? "Show fewer" : `Show all ${selectedIds.length}`}
          </Button>
        </div>
      )}

      {!readOnly && (
        <AgentSelector
          mode="multiple"
          remote={{
            filters: {
              agentType: "agent",
              excludeBuiltIn: true,
              excludeIds: agentId ? [agentId] : undefined,
            },
            enabled: canReadAgents,
          }}
          value={selectedIds}
          onValueChange={handleSelectionChange}
          // In All mode every local agent is already a subagent, so the only
          // change the picker can make is to leave one out. Its label says so.
          triggerLabel={
            localMode === "all" ? "Exclude a local agent" : `Add ${noun}`
          }
          searchPlaceholder={
            localMode === "all"
              ? "Search agents to exclude..."
              : "Search agents..."
          }
          emptyMessage="No agents found."
          createAction={
            localMode === "selected"
              ? { label: "Create a New Agent", href: "/agents/new" }
              : undefined
          }
        />
      )}
    </div>
  );
}

function OutboundAgentPill({
  target,
  readOnly,
  onRemove,
}: {
  target: A2aSubagentTarget;
  readOnly: boolean;
  onRemove: () => void;
}) {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen} modal>
      <div className="flex items-center">
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            size="sm"
            className="max-w-[200px] rounded-r-none border-r-0 text-xs"
          >
            <span className="h-2 w-2 shrink-0 rounded-full bg-green-500" />
            <Globe className="h-3 w-3 shrink-0" />
            <span className="truncate font-medium">{target.name}</span>
            <span className="rounded border px-1 text-[9px] uppercase tracking-wide text-muted-foreground">
              A2A
            </span>
          </Button>
        </PopoverTrigger>
        {!readOnly && (
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            className="rounded-l-none text-muted-foreground hover:text-destructive"
            aria-label={`Remove ${target.name}`}
            onClick={onRemove}
          >
            <X className="h-3 w-3" />
          </Button>
        )}
      </div>
      <PopoverContent
        className="w-[350px] p-0"
        side="bottom"
        align="start"
        sideOffset={8}
        avoidCollisions
      >
        <div className="flex items-start justify-between gap-2 border-b p-4">
          <div className="min-w-0 flex-1">
            <h4 className="truncate font-semibold">{target.name}</h4>
            {target.description && (
              <ExpandableText
                text={target.description}
                maxLines={2}
                className="mt-1 text-sm text-muted-foreground"
              />
            )}
          </div>
          <Button
            variant="ghost"
            size="icon-xs"
            className="shrink-0"
            onClick={() => setOpen(false)}
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
        <div className="p-4">
          <p className="text-sm text-muted-foreground">External A2A agent</p>
          {!target.enabled && (
            <p className="mt-1 text-sm text-destructive">Connection disabled</p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function OutboundAgentsEditor({
  agentId,
  readOnly,
  availableA2aAgents,
  currentA2aDelegations,
  selectedConnectionIds,
  onSelectionChange,
  assignmentsLoaded,
  assignmentsError,
  agentsPending,
  agentsError,
}: {
  agentId?: string;
  readOnly: boolean;
  availableA2aAgents: A2aRemoteAgent[];
  currentA2aDelegations: A2aDelegation[];
  selectedConnectionIds: string[];
  onSelectionChange: (ids: string[]) => void;
  assignmentsLoaded: boolean;
  assignmentsError: boolean;
  agentsPending: boolean;
  agentsError: boolean;
}) {
  // Preserve assigned rows even if the registry response is briefly behind the
  // assignment response. This also keeps a disabled or removed connection
  // visible and removable instead of turning it into an invisible id.
  const targets = useMemo(() => {
    const byConnectionId = new Map<string, A2aSubagentTarget>();
    for (const remoteAgent of availableA2aAgents) {
      byConnectionId.set(remoteAgent.connection.id, {
        connectionId: remoteAgent.connection.id,
        name: remoteAgent.name,
        description: remoteAgent.description ?? undefined,
        enabled: remoteAgent.connection.enabled,
      });
    }
    for (const delegation of currentA2aDelegations) {
      if (byConnectionId.has(delegation.connectionId)) continue;
      byConnectionId.set(delegation.connectionId, {
        connectionId: delegation.connectionId,
        name: delegation.name,
        description: delegation.description ?? undefined,
        enabled: delegation.enabled,
      });
    }
    return [...byConnectionId.values()].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }, [availableA2aAgents, currentA2aDelegations]);

  const selectedTargets = targets.filter((target) =>
    selectedConnectionIds.includes(target.connectionId),
  );
  const canEditAssignments =
    Boolean(agentId) &&
    assignmentsLoaded &&
    !assignmentsError &&
    !agentsPending &&
    !agentsError;
  const items: AssignmentComboboxItem[] = targets.map((target) => ({
    id: target.connectionId,
    name: target.name,
    description: target.description,
    badge: "A2A",
    disabled: !target.enabled,
    disabledReason: !target.enabled ? "Connection disabled" : undefined,
    icon: <Globe className="h-4 w-4" />,
  }));
  const handleToggle = (connectionId: string) => {
    if (readOnly || !canEditAssignments) return;
    onSelectionChange(
      selectedConnectionIds.includes(connectionId)
        ? selectedConnectionIds.filter((id) => id !== connectionId)
        : [...selectedConnectionIds, connectionId],
    );
  };

  return (
    <div className="flex items-start gap-3 border-t pt-4">
      <SettingIcon tone={selectedTargets.length > 0 ? "on" : "off"}>
        <Globe className="h-4 w-4" />
      </SettingIcon>
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex items-center gap-2">
          <Label>External Agents</Label>
          <Badge size="xs" variant="secondary">
            Beta
          </Badge>
        </div>
        <p className="text-xs text-muted-foreground">
          External A2A agents this one may delegate work to. They are always
          assigned explicitly.
        </p>
        {selectedTargets.length > 0 && (
          <div className="flex flex-wrap gap-2 pt-1">
            {selectedTargets.map((target) => (
              <OutboundAgentPill
                key={target.connectionId}
                target={target}
                readOnly={readOnly || !canEditAssignments}
                onRemove={() =>
                  onSelectionChange(
                    selectedConnectionIds.filter(
                      (id) => id !== target.connectionId,
                    ),
                  )
                }
              />
            ))}
          </div>
        )}
        {!agentId && (
          <p className="pt-1 text-xs text-muted-foreground">
            You can add external agents after you create this agent.
          </p>
        )}
        {agentId && (assignmentsError || agentsError) && (
          <p role="alert" className="pt-1 text-xs text-destructive">
            Outbound A2A agents could not be loaded. Reload before changing
            them.
          </p>
        )}
        {agentId &&
          !assignmentsError &&
          !agentsError &&
          (agentsPending || !assignmentsLoaded) && (
            <p className="pt-1 text-xs text-muted-foreground">
              Loading outbound agents…
            </p>
          )}
        {agentId && canEditAssignments && selectedTargets.length === 0 && (
          <p className="pt-1 text-xs text-muted-foreground">
            No outbound agents assigned.
          </p>
        )}
        {!readOnly && canEditAssignments && (
          <AssignmentCombobox
            items={items}
            selectedIds={selectedConnectionIds}
            onToggle={handleToggle}
            label="Add outbound agent"
            placeholder="Search outbound agents..."
            emptyMessage="No external A2A agents connected."
            createAction={{
              label: "Manage external agents",
              href: "/agents",
            }}
          />
        )}
      </div>
    </div>
  );
}

// Helper functions for type-specific UI text
function getSuccessMessage(agentType: AgentType, isUpdate: boolean): string {
  const messages: Record<string, { create: string; update: string }> = {
    mcp_gateway: {
      create: "MCP Gateway created successfully",
      update: "MCP Gateway updated successfully",
    },
    agent: {
      create: "Agent created successfully",
      update: "Agent updated successfully",
    },
    profile: {
      create: "Profile created successfully",
      update: "Profile updated successfully",
    },
  };
  return isUpdate ? messages[agentType].update : messages[agentType].create;
}

export const agentTypeDisplayName: Record<string, string> = {
  agent: "agent",
  mcp_gateway: "MCP Gateway",
  profile: "profile",
};

/**
 * The form's top-level section groups — the setup wizard's steps. The edit
 * wizard mounts one group per step; the create wizard mounts them all on one
 * form and shows one at a time; the default renders every group, which is
 * the whole configuration in one scroll.
 *
 * - `configuration`: identity (name, icon, description, environment), who can
 *   use it, and the instruction, suggested prompts and model of an internal
 *   agent. During creation, this also includes Agent runtime.
 * - `tools`: everything the agent reaches — tools, activation skills,
 *   knowledge sources, subagents, and hooks.
 * - `runtime`: Agent runtime and credentials on the detail page.
 * - `advanced`: Security, passthrough headers, identity
 *   provider, and labels.
 *
 * The groups a host can mount independently. `messaging` is a section of its
 * own rather than part of `configuration`: channel assignments save through
 * their own endpoint, so a surface showing only them must not also re-send the
 * configuration fields it never displayed.
 */
export type AgentFormSection =
  | "configuration"
  | "messaging"
  | "tools"
  | "advanced"
  | "runtime";

/** The default render: the whole form. */
const AGENT_FORM_SECTIONS: readonly AgentFormSection[] = [
  "configuration",
  "messaging",
  "tools",
  "runtime",
  "advanced",
];

/** What a caller-rendered footer gets to build its buttons from. */
export interface AgentFormFooterState {
  /**
   * The form element's `id`. A footer rendered into a floating bar is portaled
   * out of the `<form>`, so its submit button carries `form={formId}` to stay
   * wired to the form it no longer sits inside.
   */
  formId: string;
  /** Create mode (no agent yet) vs. edit mode. */
  isCreate: boolean;
  /** A save is in flight — disable everything that would start another. */
  isSaving: boolean;
  /** The form differs from what is saved (edit mode; always true in create). */
  isDirty: boolean;
  /**
   * The submit button may be enabled: a name is present, the visibility choice
   * is complete, no cross-environment MCP conflicts remain, and no save is in
   * flight.
   */
  canSubmit: boolean;
  /**
   * Every field is disabled and there is nothing to save. The host decides
   * what a viewer sees instead of a submit row — a page that already says why
   * shows nothing at all.
   */
  readOnly: boolean;
  /**
   * The agent runs in its own container: opening it in Chat starts a run
   * rather than a foreground conversation.
   */
  hasRuntime: boolean;
}

/** Editable values a create flow may seed from a catalog template. */
export interface AgentFormInitialValues {
  name?: string;
  icon?: string | null;
  description?: string;
  systemPrompt?: string;
  runtime?: AgentRuntimeConfig | null;
  accessAllTools?: boolean;
  /** Catalog runtimes that must bill an acting user's own subscription. */
}

export interface AgentFormProps {
  /** Agent to edit. If null/undefined, creates a new agent */
  agent?: Agent | null;
  /** Agent type: 'agent' for internal agents with prompts, 'profile' for external profiles */
  agentType?: AgentType;
  defaultIconType?: AgentIconVariant;
  /** Catalog/template defaults for a new Agent. Ignored in edit mode. */
  initialValues?: AgentFormInitialValues;
  initialRuntimeId?: string;
  /** Callback when a new agent/profile is created (not called for updates) */
  onCreated?: (created: {
    id: string;
    name: string;
    /** Whether it runs in a dedicated container runtime. */
    hasRuntime: boolean;
  }) => void;
  /** Callback after an existing agent was saved (not called for creates). */
  onSaved?: (saved: { id: string; name: string }) => void;
  /**
   * Reports whether the form holds unsaved edits, so the page hosting it can
   * guard navigation away (a wizard step change, a back link) the way the
   * modal used to guard its close.
   */
  onDirtyChange?: (isDirty: boolean) => void;
  /**
   * Which section groups to mount; defaults to all of them. An edit save
   * writes only the mounted groups' fields, so a wizard step that mounts one
   * group leaves the others exactly as saved.
   */
  sections?: readonly AgentFormSection[];
  /**
   * The mounted group (or groups) on screen; the others stay mounted but
   * hidden. The create wizard and the edit page step through every group on
   * one mount, so each editor keeps what was picked on it until the one save.
   */
  activeSection?: AgentFormSection | readonly AgentFormSection[];
  /**
   * Whether submitting the form saves. Off on the create wizard's earlier
   * steps: Enter in a field must not create the record before the last step
   * offers to.
   */
  submitEnabled?: boolean;
  /**
   * Renders the submit row — the page owns it, so that its Cancel/Back/Next
   * controls sit in the same row as the submit. Must render a `type="submit"`
   * button, or the form cannot be saved at all.
   */
  footer: (state: AgentFormFooterState) => ReactNode;
  /** When true, all fields are disabled and the save button is hidden */
  readOnly?: boolean;
  /** When true, the tools "Add MCP server" combobox starts open. */
  openToolsCombobox?: boolean;
  /**
   * The runtime came from the catalog, so the form shows that choice
   * instead of asking again.
   */
  runtimeSelectedFromCatalog?: boolean;
  /** Shown right after the Description field, e.g. the page's access block. */
  afterDescription?: ReactNode;
}

/**
 * The agent / LLM proxy / MCP gateway configuration form, embeddable in a
 * page. Callers give it a fresh mount per agent (`key={agent.id}`): several of
 * its controls are seeded from per-agent requests that land after mount —
 * delegations, subagent exclusions, the published-skill sets — and reusing a
 * mount across agents would render one agent's configuration under another's
 * name until those land, and a save would write it onto the wrong agent.
 */
export function AgentForm({
  agent,
  agentType = "profile",
  defaultIconType = "agent",
  initialValues,
  initialRuntimeId,
  onCreated,
  onSaved,
  onDirtyChange,
  sections = AGENT_FORM_SECTIONS,
  activeSection,
  submitEnabled = true,
  footer,
  readOnly = false,
  openToolsCombobox = false,
  runtimeSelectedFromCatalog = false,
  afterDescription,
}: AgentFormProps) {
  const appName = useAppName();
  // Given to the footer so a submit button portaled out of this form (into a
  // floating save bar) stays associated with it via `form={formId}`.
  const formId = useId();
  const mountedSections = new Set<AgentFormSection>(sections);
  const showConfigurationSections = mountedSections.has("configuration");
  const showMessagingSection = mountedSections.has("messaging");
  const showToolsSections = mountedSections.has("tools");
  const showAdvancedSections = mountedSections.has("advanced");
  const showRuntimeSection = mountedSections.has("runtime");
  // Whether anything on screen contributes a field to the agent record's own
  // PUT. Messaging channels alone do not — they write through their own
  // endpoint.
  const mountsAgentFields =
    showConfigurationSections ||
    showToolsSections ||
    showAdvancedSections ||
    showRuntimeSection;
  const isActiveSection = (group: AgentFormSection) =>
    activeSection === undefined ||
    (typeof activeSection === "string"
      ? activeSection === group
      : activeSection.includes(group));
  // Which records can delegate at all, mirroring the backend's
  // `DELEGATING_AGENT_TYPES` (services/agent-subagent-exclusions.ts): only an
  // `llm_proxy` is excluded, because it has no MCP surface to advertise a
  // delegation tool on. A gateway does — `routes/mcp-gateway/utils.ts` resolves
  // the Auto/Custom subagent seam through `getAgentTools` and splices the
  // result into every `tools/list` it answers — so narrowing this to `agent`
  // left a gateway with a live delegation surface and no control over it, while
  // its list page kept a Subagents column reporting on the set.
  const supportsSubagents =
    agentType === "agent" ||
    agentType === "mcp_gateway" ||
    agentType === "profile";
  const shouldLoadIdentityProviders =
    agentType === "mcp_gateway" || agentType === "agent";
  // The knowledge-source picker lives in the tools panel, so its three
  // requests — knowledge bases, connectors and this agent's exclusions — only
  // matter when that panel is mounted. Left unconditional, they fired on every
  // agent opened and every agent created, including the create form, where
  // there is no agent to have exclusions in the first place.
  //
  // Nothing downstream is stranded by switching them off: the exclusion save
  // block already refuses to run until `knowledgeSourceExclusionsLoaded`, so a
  // form without this panel leaves the stored exclusions untouched rather than
  // overwriting them with the empty default.
  const shouldLoadKnowledgeSources = showToolsSections;
  const shouldLoadLlmConfiguration = agentType === "agent";
  const { data: canReadAgents } = useHasPermissions({ agent: ["read"] });
  const { data: canReadAgentTriggers } = useHasPermissions({
    organizationSettings: ["read"],
  });
  const createAgent = useCreateProfile();
  const updateAgent = useUpdateProfile();
  // Only for the create rollback: a refused follow-up write deletes the record
  // the create just made, so nothing half set up is left behind.
  const deleteAgent = useDeleteProfile();
  const syncDelegations = useSyncAgentDelegations();
  // Every set below is seeded from its own request and saved back as a full
  // replace, so all of them gate on `isSuccess` rather than `isFetched`:
  // `isFetched` also counts a failed attempt, and seeding an empty set from one
  // turns a single failed GET into a save that deletes what it could not read.
  const { data: currentDelegations = [], isSuccess: delegationsLoaded } =
    useAgentDelegations(supportsSubagents ? agent?.id : undefined);
  const {
    data: currentA2aDelegations = [],
    isSuccess: a2aDelegationsLoaded,
    isError: a2aDelegationsError,
  } = useAgentA2aDelegations(supportsSubagents ? agent?.id : undefined);
  const a2aRemoteAgents = useA2aRemoteAgents({
    enabled: supportsSubagents && Boolean(agent?.id) && !agent?.builtIn,
  });
  const syncA2aDelegations = useSyncAgentA2aDelegations();
  const syncSubagentExclusions = useUpdateAgentSubagentExclusions();
  const syncKnowledgeSourceExclusions =
    useUpdateAgentKnowledgeSourceExclusions();
  const {
    data: currentSubagentExclusions,
    isSuccess: subagentExclusionsLoaded,
  } = useAgentSubagentExclusions(supportsSubagents ? agent?.id : undefined);
  // Which skills this gateway publishes over `skill://` (SEP-2640). A gateway
  // surface only: publishing is what an MCP gateway is for, while an agent
  // reaches skills through `load_skill` in its own runtime and has no client
  // to serve `skill://` resources to. Legacy `profile` rows are gateways under
  // an older name, so they keep the control. The API enforces the same split.
  // `skill:read` is the API's floor on these endpoints — publishing a skill
  // hands its body to every holder of the gateway's token, so it is not
  // something gateway permission alone buys. Hiding the section for a caller
  // without the capability is the difference between a control they never see
  // and one that 403s when they save.
  const { data: canReadSkills } = useHasPermissions({ skill: ["read"] });
  const showSkills =
    !!canReadSkills &&
    !agent?.builtIn &&
    (agentType === "mcp_gateway" || agentType === "profile");
  // Set on a saved gateway, by someone who may edit it. A reader who cannot
  // change it gets no section at all.
  const showGitHubActionsAccess =
    agentType === "mcp_gateway" && !!agent && !readOnly;
  const loadSkills = showSkills;
  const syncSkills = useUpdateAgentSkills();
  const syncSkillExclusions = useUpdateAgentSkillExclusions();
  const {
    data: currentSkillAssignments,
    isSuccess: skillAssignmentsLoaded,
    isError: skillAssignmentsFailed,
  } = useAgentSkills(loadSkills ? agent?.id : undefined);
  const {
    data: currentSkillExclusions,
    isSuccess: skillExclusionsLoaded,
    isError: skillExclusionsFailed,
  } = useAgentSkillExclusions(loadSkills ? agent?.id : undefined);
  // Create mode has no agent to read from, so both queries stay disabled and
  // the editors are usable at once; edit mode waits for both, because the
  // section is one full-replace save over the pair.
  const skillsQueriesEnabled = loadSkills && !!agent?.id;
  const skillsLoaded =
    !skillsQueriesEnabled || (skillAssignmentsLoaded && skillExclusionsLoaded);
  const skillsFailed =
    skillsQueriesEnabled && (skillAssignmentsFailed || skillExclusionsFailed);
  // The picker opens on the first page of skills by name; `limit` is capped at
  // 100 by the API.
  const { data: skillsPage, isFetching: skillsPageFetching } =
    useSkillsPaginated(
      {
        limit: SKILL_PICKER_PAGE_SIZE,
        offset: 0,
        sortBy: "name",
        sortDirection: "asc",
        includeContent: false,
      },
      { enabled: loadSkills },
    );
  // Typing in the picker searches the whole catalog server-side rather than
  // filtering the loaded page, so a skill past the first 100 is reachable at
  // all. Only the mode's own picker is mounted at a time, so one query serves
  // both; it stays idle until there is something to search for.
  const [skillSearch, setSkillSearch] = useState("");
  const debouncedSkillSearch = useDebouncedValue(skillSearch, 250);
  const { data: skillSearchPage, isFetching: skillSearchFetching } =
    useSkillsPaginated(
      {
        limit: SKILL_PICKER_PAGE_SIZE,
        offset: 0,
        sortBy: "name",
        sortDirection: "asc",
        search: debouncedSkillSearch,
        includeContent: false,
      },
      { enabled: loadSkills && debouncedSkillSearch.trim().length > 0 },
    );
  // The debounce is part of the wait: between the keystroke and the request the
  // picker holds only the first page, and calling that "No skills found." is
  // how a user concludes a skill they can see in the catalog does not exist.
  //
  // The first page counts for the same reason. A user who opens the picker
  // before it lands would otherwise read the settled empty message about a
  // catalog that simply has not arrived.
  const skillSearchPending =
    (skillSearch.trim().length > 0 &&
      (skillSearch !== debouncedSkillSearch || skillSearchFetching)) ||
    (skillsPageFetching && !skillsPage);
  const { data: canReadIdentityProviders } = useHasPermissions({
    identityProvider: ["read"],
  });
  const { data: canReadKnowledgeBase } = useHasPermissions({
    knowledgeSource: ["read"],
  });
  const { data: canAccessKnowledgeSettings } = useHasPermissions({
    organizationSettings: ["read"],
  });
  const isKnowledgeConfigured = useIsKnowledgeBaseConfigured();
  const { data: canReadLlmProviderApiKeys } = useHasPermissions({
    llmProviderApiKey: ["read"],
  });
  const { data: canReadLlmModels } = useHasPermissions({
    llmModel: ["read"],
  });
  const cannotReadLlmConfiguration =
    !canReadLlmProviderApiKeys && !canReadLlmModels;
  const { data: identityProviders = [] } = useIdentityProviders({
    enabled: shouldLoadIdentityProviders && !!canReadIdentityProviders,
  });
  // The bindings endpoint is a full replace: it is written only once its
  // current set has loaded, so a failed read never becomes an empty write.
  const { data: persistedIdentityBindings, isSuccess: identityBindingsLoaded } =
    useAgentIdentityBindings(
      shouldLoadIdentityProviders ? agent?.id : undefined,
    );
  const replaceIdentityBindings = useReplaceAgentIdentityBindings();
  const persistedIdentityBindingDrafts = useMemo(
    (): AgentIdentityBindingDrafts =>
      Object.fromEntries(
        (persistedIdentityBindings ?? []).map((binding) => [
          binding.identityProviderId,
          binding.externalId,
        ]),
      ),
    [persistedIdentityBindings],
  );
  // Environment isolation is always enforced by the backend for agents and MCP
  // gateways, so the tool picker reflects it (cross-environment catalogs are
  // shown disabled). When the org only has the Default environment, nothing is
  // cross-environment, so this is a no-op.
  const environmentScopingEnabled =
    agentType === "agent" || agentType === "mcp_gateway";
  const { data: environmentsData } = useEnvironments(environmentScopingEnabled);
  // Used to resolve the selected environment's name for the tools editor; the
  // EnvironmentSelector owns its own list + permission filtering.
  const environments = environmentsData?.environments ?? [];
  const { data: knowledgeBasesData } = useKnowledgeBases({
    enabled: shouldLoadKnowledgeSources && !!canReadKnowledgeBase,
  });
  const { data: connectorsData } = useConnectors({
    enabled: shouldLoadKnowledgeSources && !!canReadKnowledgeBase,
  });
  const {
    data: currentKnowledgeSourceExclusions,
    isSuccess: knowledgeSourceExclusionsLoaded,
  } = useAgentKnowledgeSourceExclusions(
    shouldLoadKnowledgeSources && canReadKnowledgeBase ? agent?.id : undefined,
  );
  // Saved and excluded sources are read by id, so ones past the picker's
  // first page still show.
  const { data: savedKnowledgeBases } = useKnowledgeBasesByIds(
    agent?.knowledgeBaseIds ?? [],
    { enabled: shouldLoadKnowledgeSources && !!canReadKnowledgeBase },
  );
  const { data: savedConnectors } = useConnectorsByIds(
    [
      ...(agent?.connectorIds ?? []),
      ...(currentKnowledgeSourceExclusions?.excludedConnectorIds ?? []),
    ],
    { enabled: shouldLoadKnowledgeSources && !!canReadKnowledgeBase },
  );
  const knowledgeBases = mergeById(knowledgeBasesData, savedKnowledgeBases);
  const connectors = mergeById(connectorsData, savedConnectors);
  const agentLlmApiKeyId = agent?.llmApiKeyId;
  const { data: availableApiKeys = [], isFetched: availableApiKeysFetched } =
    useAvailableLlmProviderApiKeys({
      includeKeyId: agentLlmApiKeyId ?? undefined,
      enabled: shouldLoadLlmConfiguration && !!canReadLlmProviderApiKeys,
    });
  const llmModelsQuery = useLlmModelsByProvider({
    enabled: shouldLoadLlmConfiguration && !!canReadLlmModels,
  });
  const { modelsByProvider } = llmModelsQuery;

  // Fetch fresh agent data on mount, so a stale row from a list is not what
  // the form is seeded from.
  const { data: freshAgent, refetch: refetchAgent } = useProfile(agent?.id);
  // What the form is seeded from, and so what "did this field change?" is
  // measured against: the fresh read once it lands, the caller's row until then.
  const persistedAgent = freshAgent || agent;
  const agentLabelsRef = useRef<ProfileLabelsRef>(null);
  const agentToolsEditorRef = useRef<AgentToolsEditorRef>(null);
  const agentToolExclusionsEditorRef =
    useRef<AgentToolExclusionsEditorRef>(null);
  const agentHooksEditorRef = useRef<AgentHooksEditorRef>(null);
  const agentActivationSkillsEditorRef =
    useRef<AgentActivationSkillsEditorRef>(null);
  // Snapshot of the form's pristine values, captured whenever the form
  // (re)populates from the loaded agent, so we can detect unsaved edits.
  const initialSnapshotRef = useRef<Record<string, unknown> | null>(null);

  // Form state
  const [name, setName] = useState("");
  const [icon, setIcon] = useState<string | null>(null);
  const [description, setDescription] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [suggestedPrompts, setSuggestedPrompts] = useState<
    Array<{ summaryTitle: string; prompt: string }>
  >([]);
  const [suggestedPromptsOpen, setSuggestedPromptsOpen] = useState(false);
  const [selectedDelegationTargetIds, setSelectedDelegationTargetIds] =
    useState<string[]>([]);
  const [selectedA2aConnectionIds, setSelectedA2aConnectionIds] = useState<
    string[]
  >([]);
  const [assignedTeamIds, setAssignedTeamIds] = useState<string[]>([]);
  // People the agent is shared with by name. Stored beside the `personal`
  // scope, so the control below reads (scope, userIds) as a fourth choice.
  const [assignedUserIds, setAssignedUserIds] = useState<string[]>([]);
  const [labels, setLabels] = useState<ProfileLabel[]>([]);
  // Both account ways unticked in this edit; see `noAccountWay`.
  const [accountWaysCleared, setAccountWaysCleared] = useState(false);
  // What a saved Claude agent's account held before its ways were first
  // changed in this edit; see `setAccountLock`.
  const accountBeforeWaysRef = useRef<{
    shownLock: AgentAccountLock | null;
    runtime: AgentRuntimeConfig;
    llmApiKeyId: string | null;
    llmModel: string | null;
  } | null>(null);
  const [llmApiKeyId, setLlmApiKeyId] = useState<string | null>(null);
  const [llmModel, setLlmModel] = useState<string | null>(null);
  // A model pool in place of the key and model; the server stores one of its
  // members as the key and model.
  const [modelPoolId, setModelPoolId] = useState<string | null>(null);
  // An auto router in place of the key and model.
  const [autoRouterId, setAutoRouterId] = useState<string | null>(null);
  const [apiKeySelectorOpen, setApiKeySelectorOpen] = useState(false);
  const [selectedToolsCount, setSelectedToolsCount] = useState(0);
  // The tools editor's live selection (pending edits included), so the
  // exclusions editor's seed treats a just-checked-but-unsaved built-in as
  // assigned instead of disabling it.
  const [pendingSelectedToolIds, setPendingSelectedToolIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [identityProviderId, setIdentityProviderId] = useState<
    string | null | undefined
  >(undefined);
  // Null until edited: the form then shows the agent's saved bindings.
  const [identityBindingDrafts, setIdentityBindingDrafts] =
    useState<AgentIdentityBindingDrafts | null>(null);
  const identityBindings =
    identityBindingDrafts ?? persistedIdentityBindingDrafts;
  const [environmentId, setEnvironmentId] = useState<string | null | undefined>(
    undefined,
  );
  // The agent's own egress policy; null inherits its environment's.
  const [networkPolicy, setNetworkPolicy] = useState<AgentNetworkPolicy | null>(
    null,
  );
  // The agent's own namespace and node pool for its runs; null follows its
  // environment.
  const [runtimeNamespace, setRuntimeNamespace] = useState<string | null>(null);
  const [runtimeNodePool, setRuntimeNodePool] = useState<string | null>(null);

  // One definition of "in this record's environment", used by the Custom
  // picker's disabled state below and by the set of sources Auto mode offers
  // to disable.
  const isInSelectedEnvironment = (connectorEnvironmentId: string | null) =>
    !environmentScopingEnabled ||
    (connectorEnvironmentId ?? null) === (environmentId ?? null);
  const environmentConnectors = connectors.filter((connector) =>
    isInSelectedEnvironment(connector.environmentId ?? null),
  );
  const agentEnvironmentName =
    environments.find((env) => env.id === environmentId)?.name ?? null;
  const [mcpEnvConflicts, setMcpEnvConflicts] = useState<McpEnvConflict[]>([]);
  // Unsaved tool/credential picks in the Custom tools editor. It keeps those
  // in its own state and writes them from `saveChanges`, so without this
  // report the form's dirty check — and every control keyed off it — would
  // read a tools-only edit as nothing to save.
  const [hasPendingToolChanges, setHasPendingToolChanges] = useState(false);
  const [scope, setScope] = useState<AgentScope>("personal");
  const [initialGrants, setInitialGrants] = useState<InitialPermissionGrant[]>(
    [],
  );
  const [knowledgeBaseIds, setKnowledgeBaseIds] = useState<string[]>([]);
  const [connectorIds, setConnectorIds] = useState<string[]>([]);
  const [passthroughHeaders, setPassthroughHeaders] = useState<string[]>([]);
  const [githubActionsAccess, setGithubActionsAccess] =
    useState<GitHubActionsAccess | null>(null);
  const [subagentLoadBalancing, setSubagentLoadBalancing] =
    useState<SubagentLoadBalancingConfig | null>(null);
  const handleSubagentWeightChange = useCallback(
    (targetAgentId: string, rawValue: string) => {
      const parsed = Number.parseInt(rawValue, 10);
      setSubagentLoadBalancing((prev) => {
        const base: SubagentLoadBalancingConfig = prev ?? {
          enabled: true,
          algorithm: "weighted",
        };
        const nextWeights = { ...(base.weights ?? {}) };
        if (Number.isNaN(parsed)) {
          delete nextWeights[targetAgentId];
        } else {
          nextWeights[targetAgentId] = Math.max(
            SUBAGENT_LOAD_BALANCING_MIN_WEIGHT,
            Math.min(SUBAGENT_LOAD_BALANCING_MAX_WEIGHT, parsed),
          );
        }
        return {
          ...base,
          weights:
            Object.keys(nextWeights).length > 0 ? nextWeights : undefined,
        };
      });
    },
    [],
  );
  const [runtime, setAgentRuntime] = useState<AgentRuntimeConfig | null>(null);
  const [runtimeOptions, setRuntimeOptions] = useState<
    AgentRuntimeOptionDraft[]
  >([]);
  const originalRuntimeId =
    initialRuntimeId ??
    (initialValues?.runtime
      ? (resolveAgentCatalogId(initialValues.runtime) ?? "custom")
      : "chat");
  const [selectedRuntimeId, setSelectedRuntimeId] =
    useState<string>(originalRuntimeId);
  // The catalog already decided this is a built-in agent; there is no
  // runtime left to pick.
  const runsOnBuiltInHarness =
    runtimeSelectedFromCatalog && selectedRuntimeId === "chat";
  const [channelAssignmentsDirty, setChannelAssignmentsDirty] = useState(false);
  const [activationSkillsDirty, setActivationSkillsDirty] = useState(false);
  const [activationSkillsReady, setActivationSkillsReady] = useState(false);
  // Takes the id to write against: on create it is the one the record was just
  // given, which does not exist when the handler is registered.
  const channelAssignmentsSaveRef = useRef<
    ((params?: { agentId: string }) => Promise<boolean>) | null
  >(null);
  const registerChannelAssignmentsSave = useCallback(
    (handler: ((params?: { agentId: string }) => Promise<boolean>) | null) => {
      channelAssignmentsSaveRef.current = handler;
    },
    [],
  );
  const [toolExposureMode, setToolExposureMode] = useState<ToolExposureMode>(
    "search_and_run_only",
  );
  // What the record will actually do. `isEnforcing` in
  // agent-credential-readiness refuses to enforce on an `accessAllTools`
  // record, so an Auto agent asks when a tool needs one whatever is stored —
  // the same shape as progressive tool loading, which Auto also pins.
  const [missingCredentialBehavior, setMissingCredentialBehavior] =
    useState<MissingCredentialBehavior>("allow");
  // New agents default to Auto mode (implicit access to all tools); editing an
  // existing agent starts from its stored value. Seeded here rather than only
  // in the reset effect below, which runs after the first commit: an existing
  // Custom agent would otherwise render one frame with the Auto tab selected,
  // and the Auto tab's editor would begin loading data it does not need.
  const [accessAllTools, setAccessAllTools] = useState(
    agent ? (agent.accessAllTools ?? false) : true,
  );
  // Auto subagent mode: new agents default to Auto (may delegate to any agent
  // the caller can access); editing overwrites this from the stored value.
  const [accessAllSubagents, setAccessAllSubagents] = useState(true);
  // "Progressive subagent loading": only a choice for Manual subagents. All
  // agents is always loaded that way, whatever this holds.
  const [progressiveSubagentLoading, setProgressiveSubagentLoading] =
    useState(false);
  // Delegation targets excluded from the Auto surface ("Auto All Except Some").
  // Inert while in Custom subagent mode. Seeded async from the backend.
  const [disabledSubagentIds, setDisabledSubagentIds] = useState<string[]>([]);
  const [disabledKnowledgeSourceIds, setDisabledKnowledgeSourceIds] = useState<
    string[]
  >([]);
  // Both knowledge fields are one list of the same shape; the Custom one spans
  // two tables, so its ids are namespaced by kind and unpicked apart on toggle.
  // Auto's are connector ids as the exclusions API stores them.
  const assignableKnowledgeSources: KnowledgeSourceOption[] = [
    ...knowledgeBases.map((kb) => ({
      id: `${KNOWLEDGE_BASE_ID_PREFIX}${kb.id}`,
      name: kb.name,
      description: kb.description,
      badge: "Knowledge base",
      connectorType: kb.connectors?.[0]?.connectorType ?? null,
    })),
    ...connectors.map((connector) => ({
      id: `${CONNECTOR_ID_PREFIX}${connector.id}`,
      name: connector.name,
      description: connector.description || connector.connectorType,
      badge: "Connector",
      connectorType: connector.connectorType,
      // Environment isolation: a connector in another environment can't be
      // used by this agent, so it is offered but not selectable.
      disabled: !isInSelectedEnvironment(connector.environmentId ?? null),
      disabledReason: "Different environment",
    })),
  ];
  const assignedKnowledgeSourceIds = [
    ...knowledgeBaseIds.map((id) => `${KNOWLEDGE_BASE_ID_PREFIX}${id}`),
    ...connectorIds.map((id) => `${CONNECTOR_ID_PREFIX}${id}`),
  ];
  const toggleAssignedKnowledgeSource = (namespacedId: string) => {
    const toggle = (previous: string[], id: string) =>
      previous.includes(id)
        ? previous.filter((selected) => selected !== id)
        : [...previous, id];
    if (namespacedId.startsWith(KNOWLEDGE_BASE_ID_PREFIX)) {
      const id = namespacedId.slice(KNOWLEDGE_BASE_ID_PREFIX.length);
      setKnowledgeBaseIds((previous) => toggle(previous, id));
      return;
    }
    const id = namespacedId.slice(CONNECTOR_ID_PREFIX.length);
    setConnectorIds((previous) => toggle(previous, id));
  };
  const toggleDisabledKnowledgeSource = (id: string) =>
    setDisabledKnowledgeSourceIds((previous) =>
      previous.includes(id)
        ? previous.filter((selected) => selected !== id)
        : [...previous, id],
    );
  // Knowledge needs an embedding model before either field can do anything, so
  // both modes say so in the same place and with the same words.
  /**
   * Knowledge is set up once for the organization, so this is a step nobody has
   * taken rather than anything wrong with this record. As a bare grey sentence
   * under a "(0)" count it read as the latter; framed, it reads as the former,
   * and carries the way out where the reader can take it.
   */
  const knowledgeNotConfiguredNotice = (
    <div className="flex flex-col items-center gap-1 rounded-md border border-dashed px-4 py-6 text-center">
      <p className="text-sm font-medium">Knowledge isn&apos;t set up</p>
      <p className="max-w-prose text-xs text-muted-foreground">
        An embedding model is set up once for the whole organization. Until one
        is, there is nothing to assign here.
      </p>
      {canAccessKnowledgeSettings && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mt-2"
          asChild
        >
          <Link href="/settings/knowledge">Configure knowledge</Link>
        </Button>
      )}
    </div>
  );
  // Skills published over `skill://`. Auto exposes every org-scoped skill in the
  // agent's environment minus exclusions; Custom publishes exactly the assigned
  // set. Both sets persist independently, so switching mode discards neither.
  // All three are seeded async from the backend.
  const [accessAllSkills, setAccessAllSkills] = useState(false);
  const [assignedSkillIds, setAssignedSkillIds] = useState<string[]>([]);
  const [excludedSkillIds, setExcludedSkillIds] = useState<string[]>([]);
  // Upstream MCP skills the gateway republishes, as `mcpSkillKey` strings.
  // Always an explicit pick, independent of the mode above.
  const [mcpSkillKeys, setMcpSkillKeys] = useState<string[]>([]);
  // Auto-mode exclusions dirty tracking: { initial, current } normalized
  // payloads reported by the exclusions editor (null until it initializes and
  // after it unmounts when the dialog closes).
  const [exclusionsState, setExclusionsState] = useState<{
    initial: AgentToolExclusions;
    current: AgentToolExclusions;
  } | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  // Determine type-specific visibility based on agentType prop
  const isInternalAgent = agentType === "agent";
  // Agents and MCP gateways can be assigned a deployment environment. For
  // agents it binds the sandbox (every agent runs its tools, including bash,
  // through the sandbox and is subject to its network egress controls,
  // whether or not it has a dedicated Agent Runtime); for MCP gateways it is
  // an attribution label so their usage falls under environment-scoped cost
  // limits.
  const supportsEnvironment = isInternalAgent || agentType === "mcp_gateway";
  const environmentHelpText =
    agentType === "mcp_gateway"
      ? "The environment this gateway belongs to, controlling which tools and knowledge it can expose to consumers."
      : "The environment for this agent's sandbox (runtime and network egress) and the tools and knowledge sources it can use.";
  const isBuiltIn = !!agent?.builtIn;
  const showActivationSkills =
    showToolsSections && isInternalAgent && !isBuiltIn && !!canReadSkills;
  const agentHooksEnabled = useFeature("agentHooksEnabled");
  const anthropicVertexAiEnabled =
    useFeature("anthropicVertexAiEnabled") === true;
  const supportsClaudeCodeSubscription =
    runtimeSupportsClaudeCodeSubscription(runtime);
  const isClaudeCodeRuntime = isClaudeCodeRuntimeConfig(runtime);
  const agentCatalogImages = useAgentCatalogImages();
  // Who may set this agent's runtime, and whether its settings are the
  // runtime's own (read-only). An existing agent's runtime is the saved one,
  // never the unsaved draft.
  const {
    canChange: canConfigureRuntime,
    canConfigure: canConfigureRuntimeSettings,
    readOnlyBy: runtimeSettingsReadOnlyBy,
    accounts: runtimeAccounts,
  } = useAgentRuntimePermissions(
    agent ? agent.runtime : runtime,
    agentCatalogImages,
  );
  // What the runtime's settings say of its agents' accounts is known: the
  // start of a new agent, and what the reader may change, wait for it.
  const runtimeAccountsKnown = runtimeAccounts !== undefined;
  // The runtime's rule names a kind of account. It holds for every agent on
  // the runtime and for every person, whatever the agent itself stores, so
  // nobody changes it here: it is changed in the runtime's settings.
  const runtimeRuleKind: AccountWay | null = runtimeAccounts?.kind
    ? runtimeAccounts.kind === "key"
      ? "provider"
      : "subscription"
    : null;
  // A runtime with a subscription card of its own that does not run Claude
  // Code: Codex, Grok Build, the Copilot CLI.
  const runtimeHasSubscriptionCard =
    !!runtime &&
    !isClaudeCodeRuntime &&
    !!runtimeSubscriptionKind(runtime.command?.[0]);
  // A runtime with two kinds of account whose rule names none leaves the
  // kind to each agent: whoever builds one chooses, with or without
  // `configure` on the runtime. Only the rule restricts. A Claude account a
  // runtime's settings store is what a new agent starts on, and holds
  // nobody to it.
  const runtimeLeavesAccountToAgent =
    !runtimeRuleKind &&
    runtimeAccountsKnown &&
    (isClaudeCodeRuntime || runtimeHasSubscriptionCard);
  // The company connection and model the rule fixes, for every agent and
  // every person alike. They are the runtime's own: an agent never stores
  // them, and keeps its own stored connection underneath.
  const runtimeFixedKeyId = runtimeAccounts?.llmApiKeyId ?? null;
  const runtimeFixedModelId = runtimeFixedKeyId
    ? (runtimeAccounts?.modelId ?? null)
    : null;
  const connectionLockedByRuntime = !!runtimeFixedKeyId;
  // What the rule fixes no longer works. The fields stay the runtime's, and
  // say so, until someone who configures the runtime chooses another.
  const fixedAccountMissing: "connection" | "model" | null =
    !connectionLockedByRuntime
      ? null
      : runtimeAccounts?.keyMissing
        ? "connection"
        : runtimeFixedModelId && runtimeAccounts?.modelMissing
          ? "model"
          : null;
  // With only the connection fixed, its model is each agent's to pick, from
  // the models the rule lists: the reader may not be able to list that
  // connection's models themselves. The rule names a model as an agent
  // stores it (`id`) and as its provider does (`modelId`); the model lists
  // here call those `dbId` and `id`.
  const ruleModels = runtimeAccounts?.models;
  const fixedConnectionModels = useMemo<LlmModel[] | null>(() => {
    if (!runtime || !connectionLockedByRuntime || runtimeFixedModelId) {
      return null;
    }
    return (ruleModels ?? [])
      .flatMap((model) =>
        isSupportedProvider(model.provider)
          ? [
              {
                id: model.modelId,
                dbId: model.id,
                displayName: model.displayName,
                provider: model.provider,
                isFree: false,
              },
            ]
          : [],
      )
      .filter((model) => runtimeModelFits(runtime, model));
  }, [runtime, connectionLockedByRuntime, runtimeFixedModelId, ruleModels]);
  // The connection has no model this runtime can run: nothing to pick.
  const fixedModelsEmpty =
    !fixedAccountMissing && fixedConnectionModels?.length === 0;
  const modelLockedByRuntime =
    connectionLockedByRuntime &&
    (!!runtimeFixedModelId || !!fixedAccountMissing || fixedModelsEmpty);
  const runtimeFixes = !connectionLockedByRuntime
    ? null
    : runtimeFixedModelId
      ? ("connection-and-model" as const)
      : ("connection" as const);
  // What the agent's company option runs on. Under a fixed connection that
  // is the runtime's, with the model it fixes or the one picked for this
  // agent among that connection's models.
  const companyKeyId = connectionLockedByRuntime
    ? runtimeFixedKeyId
    : llmApiKeyId;
  const companyModelRow = connectionLockedByRuntime
    ? (fixedConnectionModels?.find((model) => model.dbId === llmModel) ?? null)
    : null;
  const companyModelId = connectionLockedByRuntime
    ? (runtimeFixedModelId ?? companyModelRow?.dbId ?? null)
    : llmModel;
  // Where the rule names no kind, an agent's accounts belong to the people
  // who configure its runtime, and to everyone who may use a runtime that
  // leaves them to its agents.
  const canLockAccount =
    runtimeAccountsKnown &&
    !runtimeRuleKind &&
    (canConfigureRuntimeSettings === true ||
      (canConfigureRuntime === true && runtimeLeavesAccountToAgent));

  const agentRuntimeEnabled = useFeature("agentRuntime") === true;
  // The agent runs in a runtime, so its accounts show as that runtime's
  // cards.
  const runtimeCards = !!runtime && agentRuntimeEnabled;
  // A runtime saved before the deployment turned Agent Runtime off stays
  // editable, so it can be switched off.
  const runtimeEditable = agentRuntimeEnabled || !!agent?.runtime;
  const runtimePreflight = useAgentRuntimePreflight(
    agent?.id ?? "",
    agentRuntimeEnabled && !!agent?.runtime,
  );
  // "Auto" (implicit access to all tools) is the default for new agents; admins
  // can switch an agent to "Custom" (explicitly assigned tools). Implicit access
  // is scoped to tools/knowledge visible to the user AND in the agent's
  // environment.
  const autoToolsMode = accessAllTools;
  // Auto mode implies progressive loading whatever the record says: the
  // backend coerces `accessAllTools` agents to `search_and_run_only` on create
  // and on every update, so a legacy row still holding "full" is stale rather
  // than a state the switch should report.
  const progressiveToolLoading =
    autoToolsMode || toolExposureMode === "search_and_run_only";
  // Seed the exclusions editor with the backend's Auto-mode pre-fill whenever
  // saving would put the agent into Auto mode from scratch: creating a new
  // agent on the Auto tab, or editing an agent whose SAVED accessAllTools is
  // off while the Auto tab is selected. An agent already saved in Auto mode has
  // its pre-fill persisted server-side, so the editor just loads it.
  const savedAccessAllTools = persistedAgent?.accessAllTools ?? false;
  const seedDefaultExclusions =
    autoToolsMode && (agent ? !savedAccessAllTools : true);
  const builtInAgentName = agent?.builtInAgentConfig?.name;
  // A built-in agent ships with a prompt, so its editor can offer the way
  // back to it. Everything else has no default to reset to, and the control
  // is absent rather than disabled.
  const defaultSystemPrompt = builtInAgentName
    ? (BUILT_IN_AGENT_DEFAULT_SYSTEM_PROMPTS[builtInAgentName] ?? "")
    : undefined;
  const showsEnvironmentSelector =
    isInternalAgent || agentType === "mcp_gateway";
  const supportsIdentityProvider =
    agentType === "mcp_gateway" || agentType === "agent";
  // Shown while any provider is set up for agent identities, or a binding
  // remains to be cleared.
  const showAgentIdentities =
    supportsIdentityProvider &&
    (hasAgentIdentityProviders(identityProviders) ||
      Object.keys(identityBindings).length > 0);
  const mcpAuthDocsUrl = getFrontendDocsUrl(DocsPage.McpAuthentication);
  // The agents page documents this setting for gateways too.
  // Auto pins the behaviour, so the row reports what will happen rather than
  // the stored value the backend will ignore.
  const effectiveMissingCredentialBehavior: MissingCredentialBehavior =
    autoToolsMode ? "allow" : missingCredentialBehavior;
  // `selectedToolsCount` counts only tools touched since load — it is summed
  // from the editor's pending-changes map, which is empty for a record just
  // opened. `pendingSelectedToolIds` is the editor's effective selection:
  // pending edits unioned with the saved assignments of every catalog left
  // alone. That is what "assigned" means here.
  const assignedToolCount = pendingSelectedToolIds.size;
  const toolConnectionsDocsUrl = getDocsUrl(
    DocsPage.PlatformAgents,
    "missing-connections",
  );
  const toolExposureDocsUrl = getDocsUrl(
    agentType === "mcp_gateway"
      ? DocsPage.PlatformMcpGateway
      : DocsPage.PlatformAgents,
    "load-tools-when-needed",
  );
  // The provider key + model pair: internal agents, built-in ones included.
  const showsModelControl = isInternalAgent || isBuiltIn;
  // Which model "Organization default" currently means, so the control can
  // say so instead of leaving the reader to look it up. Agent Runtime agents
  // are never auto routed, so they are shown the default model alone.
  const organizationDefaultModel = useOrganizationDefaultModel({
    enabled: showsModelControl,
    followsRouting: !runtime,
  });
  // General now holds the four fields the reader came for — name, model,
  // description and instructions — so it is shown whenever any of them
  // applies, not only when the name and description do.
  const showPrimarySettingsCard =
    !isBuiltIn ||
    shouldShowDescriptionField({ agentType, isBuiltIn }) ||
    showsModelControl ||
    isInternalAgent;
  // Who may reach it — the scope picker, plus the caller's own default-agent
  // toggle. A built-in belongs to the organization and offers neither, so the
  // section would be empty.
  // A built-in offers its assigned tools and nothing else: the backend keeps a
  // built-in's other fields at their shipped values, so the All mode,
  // knowledge sources and tool behavior would not save.
  const showTools =
    agentType === "mcp_gateway" ||
    agentType === "agent" ||
    agentType === "profile";
  const showSubagents = !isBuiltIn && supportsSubagents;
  // The delegation targets and the disabled-subagent set each arrive from their
  // own request. Until both have succeeded the editors would render a
  // not-yet-seeded empty list, which reads as "delegates to nothing" and can be
  // saved as one — both sets are written back as full replaces. Create mode has
  // nothing to wait for.
  const subagentSetsLoaded =
    !agent?.id ||
    !supportsSubagents ||
    (delegationsLoaded && subagentExclusionsLoaded);
  const showsHooks = agentHooksEnabled && isInternalAgent && !isBuiltIn;
  // The tools panel is mounted only when it has a section to show: an empty
  // bordered panel would read as broken.
  const toolsPanelHasContent = showTools || showsHooks;
  // The environment comes from the form rather than the stored agent: the
  // agent update lands before the skills PUT, so a pending environment change
  // is what the API will judge the assignment against.
  const skillGateway: GatewayLike = {
    environmentId: environmentId ?? null,
  };
  // Personal skills are publishable only by their author, so the picker needs
  // to know who is signed in. Independent of the agent row — the rule holds in
  // create mode too, before any gateway exists.
  const { data: session } = useSession();
  const currentUserId = session?.user?.id ?? null;
  // Rows the admin has picked, kept for as long as they stay picked. Without
  // this a skill chosen from one search vanishes the moment the query changes —
  // it is in neither the catalog page nor the new search hits — while its id
  // stays selected and is still submitted, publishing something that can be
  // neither seen nor removed.
  const pickedAssignedSkills = useRememberedSkills(assignedSkillIds, [
    skillsPage?.data,
    skillSearchPage?.data,
    currentSkillAssignments?.skills,
  ]);
  const pickedExcludedSkills = useRememberedSkills(excludedSkillIds, [
    skillsPage?.data,
    skillSearchPage?.data,
    currentSkillExclusions?.skills,
  ]);
  // The catalog page, the server-side search hits, the rows the API returned
  // for what is already configured, and the rows picked earlier this session.
  // The merge is what keeps the picker honest: `limit` is capped at 100, so an
  // assignment outside that page would otherwise render no chip at all — the
  // count would say five while three were shown, and the missing ones could be
  // neither seen nor removed.
  const availableSkills: EditableSkill[] = useMemo(
    () =>
      mergeSkillsById(
        skillsPage?.data,
        skillSearchPage?.data,
        currentSkillAssignments?.skills,
        pickedAssignedSkills,
      ),
    [
      skillsPage,
      skillSearchPage,
      currentSkillAssignments,
      pickedAssignedSkills,
    ],
  );
  // Auto publishes org-scoped skills only, so those are the only ones worth
  // offering to exclude from it — merged with the configured exclusions for the
  // same reason as above.
  //
  // An exclusion outlives the scope it was made under: nothing prunes the id
  // when an excluded skill is re-scoped to team or personal. Such a row is kept
  // so its chip stays visible and removable — the same reason AgentSkillsEditor
  // exempts already-selected rows from its `disabled` check. Dropping it would
  // leave the count saying three while two chips showed, with the third
  // re-submitted verbatim on every save and reachable from nowhere.
  const availableSkillsForExclusion = useMemo(
    () =>
      mergeSkillsById(
        skillsPage?.data,
        skillSearchPage?.data,
        currentSkillExclusions?.skills,
        pickedExcludedSkills,
      ),
    [skillsPage, skillSearchPage, currentSkillExclusions, pickedExcludedSkills],
  );

  // Reset the form on mount and whenever the agent (or its fresh read) changes.
  useEffect(() => {
    // Refetch agent data on mount to ensure fresh data
    if (agent?.id) {
      refetchAgent();
    }

    // Use fresh agent data if available, otherwise fall back to prop
    const agentData = freshAgent || agent;

    const nextValues: AgentFormFields = agentData
      ? {
          name: agentData.name,
          icon: agentData.icon,
          description: agentData.description || "",
          systemPrompt: agentData.systemPrompt || "",
          suggestedPrompts: agentData.suggestedPrompts,
          assignedTeamIds: agentData.teams.map((t) => t.id),
          assignedUserIds: agentData.users?.map((u) => u.id) ?? [],
          labels: agentData.labels,
          llmApiKeyId: agentData.llmApiKeyId,
          llmModel: agentData.modelId,
          modelPoolId: agentData.modelPoolId ?? null,
          autoRouterId: agentData.autoRouterId ?? null,
          identityProviderId: agentData.identityProviderId ?? undefined,
          environmentId: agentData.environmentId ?? undefined,
          networkPolicy: agentData.networkPolicy ?? null,
          runtimeNamespace: agentData.runtimeNamespace ?? null,
          runtimeNodePool: agentData.runtimeNodePool ?? null,
          knowledgeBaseIds: agentData.knowledgeBaseIds,
          connectorIds: agentData.connectorIds,
          scope: agentData.scope,
          initialGrants: [],
          passthroughHeaders: agentData.passthroughHeaders ?? [],
          githubActionsAccess: agentData.githubActionsAccess ?? null,
          subagentLoadBalancing: resolveEffectiveSubagentLoadBalancingConfig(
            (agentData.subagentLoadBalancing as SubagentLoadBalancingConfig | null) ??
              null,
            agentData.accessAllSubagents ?? false,
          ),
          runtime: (agentData.runtime as AgentRuntimeConfig | null) ?? null,
          runtimeOptions:
            (agentData.runtimeOptions as AgentRuntimeOptionDraft[] | null) ??
            [],
          toolExposureMode: agentData.toolExposureMode ?? "full",
          missingCredentialBehavior:
            agentData.missingCredentialBehavior ?? "allow",
          accessAllTools: agentData.accessAllTools ?? false,
          accessAllSubagents: agentData.accessAllSubagents ?? false,
          progressiveSubagentLoading:
            agentData.progressiveSubagentLoading ?? false,
        }
      : {
          name: initialValues?.name ?? "",
          icon: initialValues?.icon ?? null,
          description: initialValues?.description ?? "",
          // Prefill a starter persona for new agents so the default is
          // visible and editable in the UI; other agent types don't surface
          // the instruction.
          systemPrompt:
            initialValues?.systemPrompt ??
            (isInternalAgent ? DEFAULT_AGENT_SYSTEM_PROMPT : ""),
          suggestedPrompts: [],
          assignedTeamIds: [],
          assignedUserIds: [],
          labels: [],
          llmApiKeyId: null,
          llmModel: null,
          modelPoolId: null,
          autoRouterId: null,
          identityProviderId: undefined,
          environmentId: undefined,
          networkPolicy: null,
          runtimeNamespace: null,
          runtimeNodePool: null,
          knowledgeBaseIds: [],
          connectorIds: [],
          scope: "personal",
          initialGrants: [],
          passthroughHeaders: [],
          githubActionsAccess: null,
          subagentLoadBalancing: null,
          runtime: initialValues?.runtime ?? null,
          runtimeOptions: [],
          // New agents default to "Auto" (implicit access to all tools);
          // admins can switch to "Custom" (explicitly assigned tools).
          toolExposureMode: "search_and_run_only",
          missingCredentialBehavior: "allow",
          accessAllTools: initialValues?.accessAllTools ?? true,
          accessAllSubagents: true,
          progressiveSubagentLoading: false,
        };

    setName(nextValues.name);
    setIcon(nextValues.icon);
    setDescription(nextValues.description);
    setSystemPrompt(nextValues.systemPrompt);
    setSuggestedPrompts(nextValues.suggestedPrompts);
    setSuggestedPromptsOpen(false);
    setLlmApiKeyId(nextValues.llmApiKeyId);
    setLlmModel(nextValues.llmModel);
    setModelPoolId(nextValues.modelPoolId);
    setAutoRouterId(nextValues.autoRouterId);
    setAssignedTeamIds(nextValues.assignedTeamIds);
    setAssignedUserIds(nextValues.assignedUserIds);
    setLabels(nextValues.labels);
    setIdentityProviderId(nextValues.identityProviderId);
    setIdentityBindingDrafts(null);
    setEnvironmentId(nextValues.environmentId);
    setNetworkPolicy(nextValues.networkPolicy);
    setRuntimeNamespace(nextValues.runtimeNamespace);
    setRuntimeNodePool(nextValues.runtimeNodePool);
    setKnowledgeBaseIds(nextValues.knowledgeBaseIds);
    setConnectorIds(nextValues.connectorIds);
    setScope(nextValues.scope);
    setInitialGrants(nextValues.initialGrants);
    setPassthroughHeaders(nextValues.passthroughHeaders);
    setGithubActionsAccess(nextValues.githubActionsAccess);
    setSubagentLoadBalancing(nextValues.subagentLoadBalancing);
    setAgentRuntime(nextValues.runtime);
    setRuntimeOptions(nextValues.runtimeOptions);
    accountBeforeWaysRef.current = null;
    setToolExposureMode(nextValues.toolExposureMode);
    setMissingCredentialBehavior(nextValues.missingCredentialBehavior);
    setAccessAllTools(nextValues.accessAllTools);
    setAccessAllSubagents(nextValues.accessAllSubagents);
    setProgressiveSubagentLoading(nextValues.progressiveSubagentLoading);
    if (!agentData) {
      // Create mode only: edit mode remounts per agent and seeds each set
      // from its own request, and clearing here would instead wipe pending
      // edits on every agent refetch.
      setSelectedDelegationTargetIds([]);
      setSelectedA2aConnectionIds([]);
      setDisabledSubagentIds([]);
      // A new gateway publishes nothing until an admin opts in, so Custom
      // with an empty set is the default rather than Auto.
      setAccessAllSkills(false);
      setAssignedSkillIds([]);
      setExcludedSkillIds([]);
      setMcpSkillKeys([]);
    }
    initialSnapshotRef.current = buildAgentFormSnapshot(nextValues);

    // Reset counts on (re)seed
    setSelectedToolsCount(0);
    lastAutoSelectedProviderRef.current = null;
  }, [agent, freshAgent, refetchAgent, isInternalAgent, initialValues]);

  // A brand-new agent starts in the org's configured landing environment for
  // its type. Kept out of the reset path above (same reasoning as the seeds
  // below) and declared after it so the reset can't overwrite the seed. Gated
  // on the same condition that renders the selector, so the form never
  // submits an environment it did not show.
  useDefaultEnvironmentSeed({
    resource: agentType === "mcp_gateway" ? "mcpGateway" : "agent",
    enabled: !agent && showsEnvironmentSelector,
    apply: setEnvironmentId,
  });

  // Sync selectedDelegationTargetIds with currentDelegations when data loads.
  // Agent refetches can update freshAgent after delegations have loaded; keeping
  // delegations out of the agent reset path avoids clearing them on save.
  // Seeding waits for success, never mere completion: a failed read seeds an
  // empty set, and the save below writes empty sets back as a full replace.
  const currentDelegationIds = currentDelegations.map((a) => a.id).join(",");
  const agentId = agent?.id;

  useEffect(() => {
    if (agentId && delegationsLoaded) {
      setSelectedDelegationTargetIds(
        currentDelegationIds.split(",").filter(Boolean),
      );
    }
  }, [agentId, currentDelegationIds, delegationsLoaded]);

  const currentA2aConnectionIds = currentA2aDelegations
    .map((assignment) => assignment.connectionId)
    .join(",");

  useEffect(() => {
    if (agentId && a2aDelegationsLoaded) {
      setSelectedA2aConnectionIds(
        currentA2aConnectionIds.split(",").filter(Boolean),
      );
    }
  }, [agentId, currentA2aConnectionIds, a2aDelegationsLoaded]);

  // Seed the Auto-mode disabled-subagents set once the exclusions load. Kept out
  // of the agent reset path (same reasoning as delegations above) so a refetch
  // doesn't wipe pending edits.
  const currentExcludedSubagentIds = (
    currentSubagentExclusions?.excludedSubagentIds ?? []
  ).join(",");

  useEffect(() => {
    if (agentId && subagentExclusionsLoaded) {
      setDisabledSubagentIds(
        currentExcludedSubagentIds.split(",").filter(Boolean),
      );
    }
  }, [agentId, currentExcludedSubagentIds, subagentExclusionsLoaded]);

  // Same for the Auto-mode disabled-knowledge-sources set, and for the same
  // reason: it arrives after the agent reset.
  const currentExcludedConnectorIds = (
    currentKnowledgeSourceExclusions?.excludedConnectorIds ?? []
  ).join(",");

  useEffect(() => {
    if (agentId && knowledgeSourceExclusionsLoaded) {
      setDisabledKnowledgeSourceIds(
        currentExcludedConnectorIds.split(",").filter(Boolean),
      );
    }
  }, [agentId, currentExcludedConnectorIds, knowledgeSourceExclusionsLoaded]);

  // Seed the published-skill sets once they load, for the same reason as the
  // subagent sets above: they arrive after the agent reset, so keeping them out
  // of that path stops a refetch from wiping pending edits.
  const currentAssignedSkillIds = (
    currentSkillAssignments?.skillIds ?? []
  ).join(",");
  const currentSavedAccessAllSkills =
    currentSkillAssignments?.accessAllSkills ?? false;
  // Sorted keys, serialized so the effect below reseeds on content, not on
  // every refetch's new array.
  const savedMcpSkillKeys = useMemo(
    () => (currentSkillAssignments?.mcpSkills ?? []).map(mcpSkillKey).sort(),
    [currentSkillAssignments],
  );
  const currentMcpSkillKeys = JSON.stringify(savedMcpSkillKeys);

  useEffect(() => {
    if (agentId && skillAssignmentsLoaded) {
      setAssignedSkillIds(currentAssignedSkillIds.split(",").filter(Boolean));
      setAccessAllSkills(currentSavedAccessAllSkills);
      setMcpSkillKeys(JSON.parse(currentMcpSkillKeys) as string[]);
    }
  }, [
    agentId,
    currentAssignedSkillIds,
    currentSavedAccessAllSkills,
    currentMcpSkillKeys,
    skillAssignmentsLoaded,
  ]);

  const currentExcludedSkillIds = (
    currentSkillExclusions?.excludedSkillIds ?? []
  ).join(",");

  useEffect(() => {
    if (agentId && skillExclusionsLoaded) {
      setExcludedSkillIds(currentExcludedSkillIds.split(",").filter(Boolean));
    }
  }, [agentId, currentExcludedSkillIds, skillExclusionsLoaded]);

  const delegationTargetCount = selectedDelegationTargetIds.length;
  const disabledSubagentCount = disabledSubagentIds.length;
  const delegationTargetIdsToSave = selectedDelegationTargetIds;
  const disabledSubagentIdsToSave = disabledSubagentIds;
  // LLM Configuration: computed values and bidirectional auto-linking
  // (same reactive pattern as prompt input: LlmProviderApiKeySelector + onProviderChange)
  const selectedApiKey = useMemo(
    () => availableApiKeys.find((k) => k.id === llmApiKeyId),
    [availableApiKeys, llmApiKeyId],
  );
  // A pool stands in for the agent's key and model, on a runtime too: its
  // runs start on one of the pool's models and fail over to the others. Not
  // where the runtime fixes the connection, which leaves no key to stand in
  // for.
  const { data: modelPools = [] } = useAvailableModelPools({
    enabled: isInternalAgent,
  });
  const agentModelPoolId = connectionLockedByRuntime ? null : modelPoolId;
  // Auto is offered to agents the platform runs itself, not to runtimes or
  // built-in agents, while auto routing is on.
  const offeredAutoRouters =
    isInternalAgent && !runtime && !agent?.builtIn
      ? organizationDefaultModel.autoRouters
      : [];
  const agentAutoRouterId = !runtime && !agent?.builtIn ? autoRouterId : null;
  // Null while the agent's router is no longer offered (auto routing off, or
  // a tier missing); it still shows as selected, under the plain "Auto".
  const agentAutoRouter = agentAutoRouterId
    ? (organizationDefaultModel.autoRouters.find(
        (router) => router.id === agentAutoRouterId,
      ) ?? null)
    : null;
  const agentModelPool = agentModelPoolId
    ? modelPools.find((pool) => pool.id === agentModelPoolId)
    : undefined;
  const isCodexRuntime = isCodexRuntimeCommand(runtime?.command?.[0]);
  // A runtime names a lock (null: each person chooses) or names none. None
  // named on a saved agent means it runs only the way its own settings say,
  // as every agent did before people could choose; on a new agent it means
  // nobody has chosen yet.
  const accountLockNamed = runtime?.accountLock !== undefined;
  const accountLock = runtime?.accountLock ?? null;
  const savedAccountLock = agent?.runtime?.accountLock ?? null;
  const accountLockChanged =
    !!runtime && runtime.accountLock !== agent?.runtime?.accountLock;
  // A custom image runs on personal Claude subscriptions only once it
  // declares Claude Code; until then a company key is its only way.
  const claudeSubscriptionUndeclared =
    !!runtime &&
    isClaudeCodeRuntime &&
    !runtimeSupportsClaudeSubscription(runtime);
  // A company-key lock puts the maintained Codex runtime on its OpenAI key, so
  // the creator's ChatGPT subscription is required only without one.
  const codexOnCompanyKey = isCodexRuntime && accountLock === "key";
  // With the company key way open, a new Codex agent runs on the connection
  // and model set for it. Only one that offers subscriptions alone still
  // takes its model from its creator's own ChatGPT subscription.
  const requiredSubscriptionKind =
    !agent &&
    isCodexRuntime &&
    // Under the runtime's rule the agent runs on the kind it names; without
    // one, on the ways the agent itself opens.
    !(runtimeRuleKind
      ? runtimeRuleKind === "provider"
      : accountLockNamed && accountLock !== "subscription")
      ? "chatgpt"
      : undefined;
  const requiredSubscription = requiredSubscriptionKind
    ? SUBSCRIPTION_CREDENTIALS[requiredSubscriptionKind]
    : null;
  const requiredSubscriptionKey = requiredSubscriptionKind
    ? availableApiKeys.find(
        (key) => key.subscriptionKind === requiredSubscriptionKind,
      )
    : undefined;
  const requiredSubscriptionSatisfied =
    !requiredSubscriptionKind ||
    selectedApiKey?.subscriptionKind === requiredSubscriptionKind;
  const selectedApiKeyIsSubscription =
    selectedApiKey !== undefined && isPersonalSubscription(selectedApiKey);
  // The provider of the agent's company connection. The reader may not be
  // able to read a connection the runtime fixes: the rule then says the
  // provider.
  const selectedKeyProvider: SupportedProvider | undefined =
    connectionLockedByRuntime
      ? (availableApiKeys.find((key) => key.id === runtimeFixedKeyId)
          ?.provider ??
        (isSupportedProvider(runtimeAccounts?.keyProvider)
          ? runtimeAccounts.keyProvider
          : undefined))
      : selectedApiKey?.provider;

  // The selected model's row: source of the derived provider (like prompt
  // input's initialProvider/currentProvider) and of the capability gating
  // for the no-tools notice below.
  const modelRow = useCallback(
    (modelDbId: string) => {
      for (const models of Object.values(modelsByProvider)) {
        const match = models?.find((m) => m.dbId === modelDbId);
        if (match) return match;
      }
      return null;
    },
    [modelsByProvider],
  );
  const selectedLlmModelRow = useMemo(
    () => (llmModel ? modelRow(llmModel) : null),
    [llmModel, modelRow],
  );

  const currentLlmProvider: SupportedProvider | null =
    selectedLlmModelRow?.provider ?? null;

  const runtimeModelFilter = useCallback(
    (model: LlmModel) => !runtime || runtimeModelFits(runtime, model),
    [runtime],
  );
  const runtimeProviderFilter = useCallback(
    (provider: SupportedProvider) =>
      !runtime || runtimeCallsProvider(runtime, provider),
    [runtime],
  );
  // The agent's key answers its conversations, so only providers that can
  // chat are offered; a runtime narrows that further.
  const apiKeyProviderFilter = useCallback(
    (provider: SupportedProvider) =>
      providerSupportsChat(provider) && runtimeProviderFilter(provider),
    [runtimeProviderFilter],
  );
  // The model the agent itself sets, checked against its runtime before a
  // create or a runtime change. A model left empty is each person's to pick,
  // so there is none to check. Under a connection the runtime fixes, the
  // model is one of that connection's, checked when the rule was saved.
  // Without the runtime's cards, as on a deployment that turned Agent Runtime
  // off, an agent with no model of its own still inherits the organization
  // default, and that one is checked.
  const effectiveLlmModelRow = connectionLockedByRuntime
    ? companyModelRow
    : (selectedLlmModelRow ??
      (llmModel || runtimeCards ? null : organizationDefaultModel.model));
  // What a Claude agent with no connection and model of its own falls back
  // to: the organization default, which the Bedrock exception below reads.
  const defaultedModelProvider =
    effectiveLlmModelRow?.provider ??
    (connectionLockedByRuntime || llmModel
      ? undefined
      : organizationDefaultModel.model?.provider);
  // The shared rule the backend applies; the Bedrock and Vertex exception
  // only lifts the maintained runtime's default, not an explicit choice.
  // A connection the runtime fixes is every agent's company key.
  // A pool is one too: its members are company connections.
  const hasCompanyKey = connectionLockedByRuntime
    ? fixedAccountMissing !== "connection"
    : !!agentModelPoolId || (!!llmApiKeyId && !selectedApiKeyIsSubscription);
  // With both ways open, a Claude agent's own setting follows its connection:
  // the company key when one is set, otherwise each person's subscription.
  // That holds for a new agent and from the edit that moves the connection or
  // the ways: a stored agent keeps what its runs use today until then. Under
  // the runtime's rule the agent's own setting is not what its runs use, and
  // stays as it is.
  const ownAccountEdited =
    !agent ||
    accountLockChanged ||
    (llmApiKeyId ?? null) !== (agent.llmApiKeyId ?? null) ||
    agentModelPoolId !== (agent.modelPoolId ?? null);
  const ownClaudeAuthentication =
    runtime &&
    isClaudeCodeRuntime &&
    accountLockNamed &&
    accountLock === null &&
    ownAccountEdited &&
    !claudeSubscriptionUndeclared &&
    !runtimeRuleKind
      ? hasCompanyKey
        ? ("provider" as const)
        : ("subscription" as const)
      : runtime?.claudeCode?.authentication;
  const runtimeWithOwnAccount = useMemo(
    () =>
      runtime &&
      ownClaudeAuthentication &&
      runtime.claudeCode?.authentication !== ownClaudeAuthentication
        ? {
            ...runtime,
            claudeCode: {
              ...runtime.claudeCode,
              authentication: ownClaudeAuthentication,
            },
          }
        : runtime,
    [runtime, ownClaudeAuthentication],
  );
  // Under the runtime's rule a Claude agent runs on the kind it names. A
  // saved agent with no lock named runs on the Claude account it always ran
  // on: on a custom image, its company API key.
  const usesClaudeSubscription =
    isClaudeCodeRuntime && runtimeRuleKind
      ? runtimeRuleKind === "subscription"
      : !!runtimeWithOwnAccount &&
        runtimeRequestsClaudeSubscription(
          withClaudeAccountItRuns({
            runtime: runtimeWithOwnAccount,
            savedBeforeChoosing: !!agent && !accountLockNamed,
          }),
        ) &&
        (ownClaudeAuthentication === "subscription" ||
          ((selectedKeyProvider ?? defaultedModelProvider) !== "bedrock" &&
            !anthropicVertexAiEnabled));
  // The personal subscription a runtime other than Claude Code can run on:
  // Codex on ChatGPT, Grok Build on SuperGrok, the Copilot CLI on GitHub
  // Copilot. Every other runtime has only the company key.
  const offeredSubscriptionKind =
    !runtime || isClaudeCodeRuntime
      ? null
      : runtimeSubscriptionKind(runtime.command?.[0]);
  const offeredSubscription = offeredSubscriptionKind
    ? SUBSCRIPTION_CREDENTIALS[offeredSubscriptionKind]
    : null;
  // The Copilot CLI's company accounts are the organization's enterprise
  // plans, one option each, instead of a company API key.
  const isCopilotRuntime = isCopilotRuntimeCommand(runtime?.command?.[0]);
  const copilotPlans = useMemo(
    () =>
      isCopilotRuntime
        ? availableApiKeys.filter(
            (key) =>
              key.provider === "github-copilot" &&
              isOrganizationSubscription(key),
          )
        : [],
    [isCopilotRuntime, availableApiKeys],
  );
  // Those plans as cards. A plan the runtime's rule fixes is the one company
  // account its agents have: it is the only plan card, and shows by the name
  // the rule gives when the reader cannot read the plan itself.
  const copilotPlanCards = useMemo(() => {
    const cards = copilotPlans.map((plan) => ({
      id: plan.id,
      ...enterprisePlanCard(plan),
    }));
    if (!isCopilotRuntime || !runtimeFixedKeyId) return cards;
    return [
      cards.find((card) => card.id === runtimeFixedKeyId) ?? {
        id: runtimeFixedKeyId,
        ...namedEnterprisePlanCard(runtimeAccounts?.keyName),
      },
    ];
  }, [
    copilotPlans,
    isCopilotRuntime,
    runtimeFixedKeyId,
    runtimeAccounts?.keyName,
  ]);
  // A runtime with a subscription of its own runs its company key on that
  // vendor too: Grok Build on an xAI key beside SuperGrok, Codex on OpenAI.
  const companyProviderFilter = useCallback(
    (provider: SupportedProvider) =>
      runtime
        ? runtimeCompanyProviderFits(runtime, provider)
        : apiKeyProviderFilter(provider),
    [apiKeyProviderFilter, runtime],
  );
  // Only pools the runtime can call every provider of: the API checks each
  // member's model when the pool is saved on the agent.
  const runtimePoolFilter = useCallback(
    (pool: { providers: SupportedProvider[] }) =>
      pool.providers.every(companyProviderFilter),
    [companyProviderFilter],
  );
  // A key added from the picker is selected at once, so its dialog offers the
  // providers the picker lists and no others.
  const allowedApiKeyProviders = useMemo(
    () => SupportedProviders.filter(companyProviderFilter),
    [companyProviderFilter],
  );
  // More than one account to allow or leave out: someone has to choose.
  const choosesAmongAccounts =
    isClaudeCodeRuntime ||
    (!!offeredSubscription &&
      (!isCopilotRuntime || copilotPlanCards.length > 0));
  const ownAccountKind: "subscription" | "provider" = isClaudeCodeRuntime
    ? usesClaudeSubscription
      ? "subscription"
      : "provider"
    : selectedApiKeyIsSubscription
      ? "subscription"
      : "provider";
  // A lock to subscriptions needs a subscription to run on: the runtime's
  // own, or the one the agent's own account is.
  const subscriptionLockAllowed =
    !!offeredSubscriptionKind || ownAccountKind === "subscription";
  // Checked only for people who see the lock and only when this edit moves
  // the lock or the agent's account: the backend leaves an unchanged pair be.
  const accountChangedInEdit =
    !agent ||
    accountLockChanged ||
    (llmApiKeyId ?? null) !== (agent.llmApiKeyId ?? null) ||
    (llmModel ?? null) !== (agent.modelId ?? null) ||
    agentModelPoolId !== (agent.modelPoolId ?? null) ||
    (ownClaudeAuthentication ?? null) !==
      (agent.runtime?.claudeCode?.authentication ?? null);
  // The company card asks for nothing: its connection and model are each
  // set here for every run, or left to each person.
  const accountLockProblem =
    canLockAccount &&
    accountChangedInEdit &&
    accountLock === "subscription" &&
    !subscriptionLockAllowed
      ? "To allow only personal subscriptions, this agent's own connection must be a personal subscription."
      : null;
  const accountLockedForViewer = !!savedAccountLock && !canLockAccount;
  // What changing an agent's accounts takes on its runtime, as the lines
  // under the cards say it: `use` where the runtime leaves the kind to each
  // agent, `configure` where its rule names it or it has one account.
  const accountChangeNeeds = runtimeLeavesAccountToAgent ? "use" : "configure";
  // Under the kind its runtime's rule names, an agent's own connection and
  // model stay its builder's to pick. The agent's own lock holds them as
  // well, for someone who may not change it.
  const accountPairLockedForViewer = !runtimeRuleKind && accountLockedForViewer;
  // The cards show the ways without taking a tick: said under them, where
  // the locked line does not already say it. Not while access is unknown,
  // and not under the runtime's rule, which shows one card with no box.
  const accountWaysReadOnlyForViewer =
    !runtimeRuleKind &&
    canConfigureRuntimeSettings === false &&
    runtimeAccountsKnown &&
    !canLockAccount &&
    !accountLockedForViewer &&
    !!runtime &&
    agentRuntimeEnabled &&
    choosesAmongAccounts;
  // The one way the agent's own settings give its runs.
  const ownWay: "subscription" | "provider" = isClaudeCodeRuntime
    ? usesClaudeSubscription
      ? "subscription"
      : "provider"
    : isCodexRuntime
      ? codexOnCompanyKey
        ? "provider"
        : "subscription"
      : ownAccountKind;
  // What the cards show. With no lock named: a saved agent runs only its own
  // way, and stays on its own connection; a new agent leaves both ways open
  // until its start is applied. Under the runtime's rule they show the kind
  // it names, whatever the agent stores.
  const shownAccountLock: AgentAccountLock | null = runtimeRuleKind
    ? lockToWay(runtimeRuleKind)
    : accountLockNamed
      ? claudeSubscriptionUndeclared && accountLock === null
        ? "key"
        : accountLock
      : agent
        ? lockToWay(ownWay)
        : claudeSubscriptionUndeclared
          ? "key"
          : null;
  // A new agent whose ways nobody has chosen yet: someone who may choose must
  // tick one or both before it is created.
  const accountWaysUnchosen =
    !agent &&
    !!runtime &&
    agentRuntimeEnabled &&
    !accountLockNamed &&
    canLockAccount &&
    choosesAmongAccounts &&
    !claudeSubscriptionUndeclared;
  // No way ticked: not chosen yet, or both unticked in this edit. No lock
  // says that, so the form holds it and cannot be saved until one is ticked.
  // Only where there are cards to tick: a runtime with one always-on card,
  // or none, has nothing to select.
  const noAccountWay =
    accountWaysUnchosen ||
    (accountWaysCleared && !!runtime && choosesAmongAccounts);
  const subscriptionWayOpen =
    !noAccountWay && accountWays(shownAccountLock).subscription;
  const companyWayOpen =
    !noAccountWay && accountWays(shownAccountLock).provider;
  // "Both unticked" belongs to the cards it was said on. Another runtime, or
  // none, starts from what its own lock says.
  const accountCardsOf = runtime
    ? `${runtime.command?.[0] ?? ""}:${runtime.inferenceProtocol}`
    : null;
  useEffect(() => {
    setAccountWaysCleared(false);
  }, [accountCardsOf]);
  const effectiveRuntimeModelCompatibility =
    runtime && effectiveLlmModelRow
      ? getAgentRuntimeModelCompatibility({
          inferenceProtocol: runtime.inferenceProtocol,
          runtimeCommand: runtime.command,
          provider: effectiveLlmModelRow.provider,
          modelId: effectiveLlmModelRow.id,
          supportedEndpoints:
            effectiveLlmModelRow.capabilities?.supportedEndpoints,
        })
      : null;
  const runtimeHasLocalChanges =
    JSON.stringify(runtime) !== JSON.stringify(agent?.runtime ?? null);
  // The model set for each plan is part of the agent's account, saved with
  // it whoever may change that.
  const planModelsChanged =
    JSON.stringify(runtime?.connectionModels ?? {}) !==
    JSON.stringify(agent?.runtime?.connectionModels ?? {});
  const runtimeModelIncompatibility =
    !runtime || usesClaudeSubscription
      ? null
      : effectiveRuntimeModelCompatibility
        ? effectiveRuntimeModelCompatibility.compatible
          ? null
          : effectiveRuntimeModelCompatibility.message
        : !runtimeHasLocalChanges
          ? (runtimePreflight.data?.incompatible ?? null)
          : null;

  // Pairing a no-tools model (e.g. Microsoft 365 Copilot) with a tooled
  // agent is allowed — chat omits the tools for that model — but the user
  // must learn that before the first message, not from a silent no-op.
  const showNoToolsModelNotice =
    !connectionLockedByRuntime &&
    selectedLlmModelRow?.capabilities?.supportsToolCalling === false &&
    (accessAllTools || selectedToolsCount > 0);

  // Track the provider that was active when auto-selection last ran,
  // so we only auto-select when the provider actually changes (not when the user clears the key).
  const lastAutoSelectedProviderRef = useRef<string | null>(null);
  const pendingModelAutoSelectionRef = useRef<{
    keyId: string;
    modelId: string | null;
  } | null>(null);
  const modelCatalogLoaded =
    llmModelsQuery.data !== undefined ||
    Object.keys(modelsByProvider).length > 0;

  // A saved agent can hold a model and no connection: one picked on a
  // connection its runtime fixed. Once the runtime fixes none, the agent
  // still holds that model, and its connection field is empty and asks for
  // one.
  const savedWithModelAlone =
    !!agent &&
    !agent.llmApiKeyId &&
    !llmApiKeyId &&
    !!llmModel &&
    llmModel === (agent.modelId ?? null);

  // Reactive Model → Key: auto-select key when provider changes
  // (mirrors LlmProviderApiKeySelector's auto-select useEffect in prompt input)
  useEffect(() => {
    // The connection is the runtime's: a model picked on it moves no key.
    if (connectionLockedByRuntime) return;
    // Don't auto-select if no model/provider is set
    if (!currentLlmProvider) {
      lastAutoSelectedProviderRef.current = null;
      return;
    }
    // That is how the agent was saved, not a model just picked: no
    // connection is chosen for it here.
    if (savedWithModelAlone) {
      lastAutoSelectedProviderRef.current = currentLlmProvider;
      return;
    }
    // Don't auto-select if no keys available (still loading)
    if (availableApiKeys.length === 0) return;
    // If current key already matches the model's provider, nothing to do
    if (selectedApiKey?.provider === currentLlmProvider) {
      lastAutoSelectedProviderRef.current = currentLlmProvider;
      return;
    }
    // Only auto-select when the provider actually changed (not when user cleared the key)
    if (lastAutoSelectedProviderRef.current === currentLlmProvider) return;

    // Auto-select best key for this provider (personal > team > org)
    const scopePriority = { personal: 0, team: 1, org: 2 } as const;
    const providerKeys = availableApiKeys
      .filter((k) => k.provider === currentLlmProvider)
      .sort(
        (a, b) =>
          (scopePriority[a.scope as keyof typeof scopePriority] ?? 3) -
          (scopePriority[b.scope as keyof typeof scopePriority] ?? 3),
      );

    if (providerKeys.length > 0) {
      setLlmApiKeyId(providerKeys[0].id);
    }
    lastAutoSelectedProviderRef.current = currentLlmProvider;
  }, [
    currentLlmProvider,
    availableApiKeys,
    selectedApiKey,
    connectionLockedByRuntime,
    savedWithModelAlone,
  ]);

  // A missing catalog is not evidence that a key has no compatible model. Keep
  // this pending until the selected key's model rows have arrived.
  const handleLlmApiKeyChange = useCallback(
    (keyId: string | null) => {
      setLlmApiKeyId(keyId);
      if (!keyId) {
        pendingModelAutoSelectionRef.current = null;
        return;
      }
      if (!availableApiKeys.some((key) => key.id === keyId)) return;
      pendingModelAutoSelectionRef.current = { keyId, modelId: llmModel };
    },
    [availableApiKeys, llmModel],
  );
  const {
    cancelPendingCreatedKeySelection,
    createDialog: createApiKeyDialog,
    onAddApiKey,
  } = useLlmProviderApiKeyCreateDialog({
    availableKeys: availableApiKeys,
    // On a runtime's cards a new key is the connection alone: its model is
    // picked after it, or left to each person.
    onSelectKey: (keyId) => {
      if (!runtimeCards) {
        handleLlmApiKeyChange(keyId);
        return;
      }
      pendingModelAutoSelectionRef.current = null;
      setLlmApiKeyId(keyId);
      setLlmModel(null);
    },
    onBeforeOpen: () => setApiKeySelectorOpen(false),
    allowedProviders: allowedApiKeyProviders,
  });

  // A manual choice wins if it races a deferred model or newly-created-key selection.
  const handleLlmModelChange = useCallback(
    (modelId: string | null) => {
      cancelPendingCreatedKeySelection();
      pendingModelAutoSelectionRef.current = null;
      setLlmModel(modelId);
      // Reset auto-select tracking so provider change triggers key selection.
      lastAutoSelectedProviderRef.current = null;
    },
    [cancelPendingCreatedKeySelection],
  );

  useEffect(() => {
    const pending = pendingModelAutoSelectionRef.current;
    if (!pending || pending.keyId !== llmApiKeyId || !modelCatalogLoaded)
      return;
    if (pending.modelId !== llmModel) {
      pendingModelAutoSelectionRef.current = null;
      return;
    }
    const key = availableApiKeys.find(
      (candidate) => candidate.id === pending.keyId,
    );
    if (!key) return;
    const compatibleModels = (modelsByProvider[key.provider] ?? []).filter(
      runtimeModelFilter,
    );
    setLlmModel(
      pickConnectionModel({
        bestModelId: key.bestModelId,
        compatibleModels,
      }),
    );
    pendingModelAutoSelectionRef.current = null;
  }, [
    availableApiKeys,
    llmApiKeyId,
    llmModel,
    modelCatalogLoaded,
    modelsByProvider,
    runtimeModelFilter,
  ]);

  // A maintained catalog runtime can require the vendor's own subscription
  // rather than merely prefer the most highly ranked key. Apply the connected
  // personal subscription once its async key list arrives, including its best
  // compatible model, but never keep overriding later user edits.
  const catalogSubscriptionAppliedRef = useRef(false);
  useEffect(() => {
    if (
      agent ||
      catalogSubscriptionAppliedRef.current ||
      !requiredSubscriptionKey
    ) {
      return;
    }
    catalogSubscriptionAppliedRef.current = true;
    handleLlmApiKeyChange(requiredSubscriptionKey.id);
  }, [agent, handleLlmApiKeyChange, requiredSubscriptionKey]);

  // An update sends the section groups the caller mounted and nothing else:
  // the PUT is partial, and a field the user could not see is held here as
  // whatever this mount was seeded with — re-sending it forks a config version
  // and writes an audit record for an edit nobody made. Within a mounted group
  // the environment and the key/model pair go further and are sent only once
  // they actually change: re-sending an environment or a model the caller may
  // no longer assign turns an unrelated edit into a permission error.
  const savedEnvironmentId = persistedAgent?.environmentId ?? null;
  const environmentChanged =
    !!persistedAgent && (environmentId ?? null) !== savedEnvironmentId;
  // Writing it takes permission to update environments, so it is sent only
  // when it changed.
  const networkPolicyChanged =
    !!persistedAgent &&
    hasUnsavedChanges(persistedAgent.networkPolicy ?? null, networkPolicy);
  // Like the network policy: sent only when changed.
  const runtimeNamespaceChanged =
    !!persistedAgent &&
    (persistedAgent.runtimeNamespace ?? null) !== runtimeNamespace;
  const runtimeNodePoolChanged =
    !!persistedAgent &&
    (persistedAgent.runtimeNodePool ?? null) !== runtimeNodePool;
  // Saving it asks whether the editor may use its GitHub App, so it is sent
  // only when it changed.
  const identityBindingsToSave = agentIdentityBindingsToSave(identityBindings);
  const identityBindingsChanged =
    supportsIdentityProvider &&
    hasUnsavedChanges(
      agentIdentityBindingsToSave(persistedIdentityBindingDrafts),
      identityBindingsToSave,
    );
  const githubActionsAccessChanged =
    !!persistedAgent &&
    hasUnsavedChanges(
      persistedAgent.githubActionsAccess ?? null,
      githubActionsAccess,
    );
  const effectiveSubagentLoadBalancing =
    resolveEffectiveSubagentLoadBalancingConfig(
      subagentLoadBalancing,
      accessAllSubagents,
    );
  const subagentLoadBalancingChanged =
    !!persistedAgent &&
    hasUnsavedChanges(
      persistedAgent.subagentLoadBalancing ?? null,
      effectiveSubagentLoadBalancing,
    );
  // The API validates the key and the model against each other, so whichever
  // one moved, both go.
  // Under a connection the runtime fixes, only the model is the agent's to
  // set or clear, where the runtime fixes none.
  // A Claude agent drops its connection as soon as it is locked to
  // subscriptions (`setAccountLock`); any other keeps it in the form until
  // the save, for the company card ticked again. Saved under that lock, a
  // company connection with no model or with a model the runtime's
  // subscription does not serve would be nobody's: clear it only once the
  // key list and model catalog positively confirm that, so an unloaded or
  // unreadable personal subscription is never wiped and a model the
  // subscription serves stays intact (runs keep it via
  // `keptSubscriptionModel`, while the API cannot store a model without its
  // connection).
  const selectedKeyIsConfirmedCompany =
    availableApiKeysFetched &&
    selectedApiKey !== undefined &&
    !isPersonalSubscription(selectedApiKey);
  const selectedModelUnusedBySubscription =
    !llmModel ||
    (modelCatalogLoaded &&
      selectedLlmModelRow !== null &&
      (!offeredSubscription ||
        selectedLlmModelRow.provider !== offeredSubscription.provider));
  const companyPairUnused =
    !!runtime &&
    agentRuntimeEnabled &&
    !isClaudeCodeRuntime &&
    !connectionLockedByRuntime &&
    !accountPairLockedForViewer &&
    accountLock === "subscription" &&
    selectedKeyIsConfirmedCompany &&
    selectedModelUnusedBySubscription;
  const clearsUnusedCompanyPair =
    companyPairUnused &&
    !!persistedAgent &&
    (!!persistedAgent.llmApiKeyId || !!persistedAgent.modelId);
  const llmSelectionChanged =
    clearsUnusedCompanyPair ||
    (!!persistedAgent &&
      ((connectionLockedByRuntime
        ? !runtimeFixedModelId &&
          (llmModel ?? null) !== (persistedAgent.modelId ?? null)
        : (llmApiKeyId ?? null) !== (persistedAgent.llmApiKeyId ?? null) ||
          (llmModel ?? null) !== (persistedAgent.modelId ?? null)) ||
        agentModelPoolId !== (persistedAgent.modelPoolId ?? null) ||
        agentAutoRouterId !== (persistedAgent.autoRouterId ?? null)));
  // An agent the platform runs itself names a key and a model together. On
  // a runtime's cards each is optional: what is left empty is each person's
  // to pick.
  const hasCompleteLlmSelection =
    runtimeCards || Boolean(llmApiKeyId) === Boolean(llmModel);
  // A saved agent can hold half a pair: a copy keeps its source's model but
  // not the source's key. An edit that leaves the pair alone does not send it,
  // and the backend keeps it, so only a new agent or a moved pair must be
  // complete. The model control still asks for the missing half.
  const llmSelectionBlocksSave =
    !hasCompleteLlmSelection && (!persistedAgent || llmSelectionChanged);
  // Nothing provides a default command any more, so a new runtime or a new
  // image names its own. A saved runtime without one keeps its image's command.
  // An alternative is a whole runtime: it needs its own name and image too.
  const runtimeOptionsIncomplete =
    !!runtime &&
    runtimeOptions.some(
      (option) =>
        runtimeOptionNameError(option.name, runtimeOptions) !== null ||
        !option.runtime.image.trim(),
    );
  const needsRuntimeContainer =
    runtimeOptionsIncomplete ||
    (!!runtime &&
      (!runtime.image.trim() ||
        (!runtime.command?.length && runtime.image !== agent?.runtime?.image)));

  // Moving an agent out of the environment its tools belong to strands them.
  // The tools editor refuses that itself, but the Configuration step does not
  // mount it — so on that step the same verdict is computed from the saved
  // assignments, and a pending or failed read counts as "still blocked".
  const environmentConflicts = useAgentEnvironmentConflicts({
    agentId: agent?.id,
    environmentId: environmentId ?? null,
    agentType,
    enabled:
      environmentChanged &&
      !showToolsSections &&
      showTools &&
      environmentScopingEnabled,
  });

  const performSave = useCallback(async (): Promise<boolean> => {
    const trimmedName = name.trim();
    const trimmedSystemPrompt = systemPrompt.trim();

    if (!trimmedName) {
      toast.error("Name is required");
      return false;
    }

    // Save any unsaved label before submitting
    const updatedLabels = agentLabelsRef.current?.saveUnsavedLabel() || labels;

    const validSuggestedPrompts = normalizeSuggestedPrompts(suggestedPrompts);
    const normalizedDescription = shouldShowDescriptionField({
      agentType,
      isBuiltIn,
    })
      ? description.trim() || null
      : undefined;

    // Create carries the staged policy in the same request as the new agent,
    // so a Manual agent never exists briefly in the default All mode.
    const activationSkillPolicy =
      !agent && showActivationSkills
        ? agentActivationSkillsEditorRef.current?.getCreatePolicy()
        : undefined;
    const runtimeWithClaudeAccount =
      runtimeWithOwnAccount &&
      !supportsClaudeCodeSubscription &&
      runtimeWithOwnAccount.claudeCode?.authentication === "subscription"
        ? {
            ...runtimeWithOwnAccount,
            claudeCode: {
              ...runtimeWithOwnAccount.claudeCode,
              authentication: "provider" as const,
            },
          }
        : runtimeWithOwnAccount;
    // The lock is sent only when it moved (null unlocks); an absent field
    // keeps the stored one.
    let runtimeToSave: RuntimePayload | null = runtimeWithClaudeAccount;
    if (runtimeWithClaudeAccount) {
      const { accountLock: lock, ...withModels } = runtimeWithClaudeAccount;
      // A model per plan is stored only where the plan is left to each
      // person: not beside a plan the agent or its runtime sets.
      const rest =
        llmApiKeyId || connectionLockedByRuntime
          ? withPlanModels(withModels, {})
          : withModels;
      runtimeToSave = accountLockChanged
        ? { ...rest, accountLock: lock ?? null }
        : rest;
    }

    // A connection the runtime fixes is never the agent's to store: no
    // connection is sent, and a model only where one was picked on it.
    const accountPair = accountPairToSave({
      llmApiKeyId,
      modelId: companyModelId,
      fixed: connectionLockedByRuntime
        ? { modelId: runtimeFixedModelId }
        : null,
      companyPairUnused,
    });

    setIsSaving(true);

    // Persist the published-skill sets, each only when it changed (same
    // no-op-audit reasoning as the delegation sets below). The assignment PUT
    // carries the Auto toggle with it, so a mode flip alone is a change worth
    // writing. Skipped entirely while the reads behind the editors have not
    // succeeded: the sets on screen are then defaults, not the gateway's.
    const savePublishedSkills = async (targetAgentId: string) => {
      if (!showSkills || !skillsLoaded || !targetAgentId) return;
      // Sent only when edited: the field is optional precisely so a save of
      // the other settings never reverts upstream picks another admin made
      // after this form loaded.
      const mcpSkillsChanged = hasUnsavedChanges(
        savedMcpSkillKeys,
        [...mcpSkillKeys].sort(),
      );
      if (
        hasUnsavedChanges(
          [...(currentSkillAssignments?.skillIds ?? [])].sort(),
          [...assignedSkillIds].sort(),
        ) ||
        (currentSkillAssignments?.accessAllSkills ?? false) !==
          accessAllSkills ||
        mcpSkillsChanged
      ) {
        await syncSkills.mutateAsync({
          agentId: targetAgentId,
          assignments: {
            accessAllSkills,
            skillIds: assignedSkillIds,
            ...(mcpSkillsChanged
              ? { mcpSkills: mcpSkillKeys.map(mcpSkillFromKey) }
              : {}),
          },
        });
      }
      if (
        hasUnsavedChanges(
          [...(currentSkillExclusions?.excludedSkillIds ?? [])].sort(),
          [...excludedSkillIds].sort(),
        )
      ) {
        await syncSkillExclusions.mutateAsync({
          agentId: targetAgentId,
          exclusions: { excludedSkillIds },
        });
      }
    };

    try {
      let savedAgentId: string;
      // Whether the agent PUT came back with the updated row. The success
      // toast waits for the writes after it, so this carries the verdict there.
      let updateConfirmed = false;

      // Save tool changes FIRST (before agent update triggers refetch that clears pending changes)
      if (agent) {
        await agentToolsEditorRef.current?.saveChanges({
          resourceLabel: agentTypeDisplayName[agentType] || "resource",
        });
      }

      if (agent && isBuiltIn && builtInAgentName) {
        const builtInAgentConfig = { name: builtInAgentName };

        const updated = await updateAgent.mutateAsync({
          id: agent.id,
          data: {
            builtInAgentConfig,
            // An emptied prompt is stored as null, which the runtime reads as
            // the shipped default.
            systemPrompt: trimmedSystemPrompt || null,
            ...(llmSelectionChanged && {
              llmApiKeyId: llmApiKeyId || null,
              modelId: llmModel || null,
              modelPoolId: agentModelPoolId,
            }),
          },
        });
        savedAgentId = updated?.id ?? agent.id;
        if (updated?.id) {
          toast.success("Built-in agent updated successfully");
        }
      } else if (agent && !mountsAgentFields) {
        // A surface showing only the messaging channels has no field of the
        // agent record on it. Their assignments have already been written by
        // `handleSave`; a PUT here would carry an empty body, and an empty
        // body still forks a config version and writes an audit record for an
        // edit nobody made.
        savedAgentId = agent.id;
        updateConfirmed = true;
      } else if (agent) {
        // Update existing agent
        const updated = await updateAgent.mutateAsync({
          id: agent.id,
          data: {
            // The configuration group: who the agent is, what it is told, and
            // who may reach it.
            ...(showConfigurationSections && {
              name: trimmedName,
              icon: icon || null,
              ...(normalizedDescription !== undefined && {
                description: normalizedDescription,
              }),
              ...(isInternalAgent && {
                systemPrompt: trimmedSystemPrompt || null,
                ...(((isClaudeCodeRuntime &&
                  (runtimeHasLocalChanges ||
                    (canConfigureRuntime === true &&
                      runtimeWithClaudeAccount !== runtime))) ||
                  (accountLockChanged && canLockAccount) ||
                  planModelsChanged) && {
                  runtime: runtimeToSave,
                }),
                ...(llmSelectionChanged && {
                  ...accountPair,
                  modelPoolId: agentModelPoolId,
                  autoRouterId: agentAutoRouterId,
                }),
              }),
            }),
            // The Advanced group: labels, the identity provider, security,
            // header passthrough.
            ...(showAdvancedSections && {
              labels: updatedLabels,
              // The environment and the suggested prompts are edited on this
              // group's surface, so they are written with it — a group only
              // ever sends the fields it showed.
              ...(isInternalAgent && {
                suggestedPrompts: validSuggestedPrompts,
              }),
              ...(supportsEnvironment &&
                environmentChanged && {
                  environmentId: environmentId ?? null,
                }),
              ...(isInternalAgent && networkPolicyChanged && { networkPolicy }),
              ...(isInternalAgent &&
                runtimeNamespaceChanged && { runtimeNamespace }),
              ...(isInternalAgent &&
                runtimeNodePoolChanged && { runtimeNodePool }),
              ...(supportsIdentityProvider && {
                identityProviderId: identityProviderId || null,
              }),
              ...(agentType === "mcp_gateway" && {
                passthroughHeaders:
                  passthroughHeaders.length > 0 ? passthroughHeaders : null,
              }),
              ...(showGitHubActionsAccess &&
                githubActionsAccessChanged && { githubActionsAccess }),
            }),
            ...(showRuntimeSection &&
              runtimeEditable &&
              canConfigureRuntime === true && {
                runtime: runtimeToSave,
                // Alternatives exist beside a runtime, never instead of one.
                runtimeOptions: runtimeToSave ? runtimeOptions : null,
              }),
            // The tools group: what the agent may reach, and how.
            ...(showToolsSections && {
              knowledgeBaseIds: knowledgeBaseIds,
              connectorIds: connectorIds,
              toolExposureMode,
              missingCredentialBehavior,
              accessAllTools,
              ...(supportsSubagents && {
                accessAllSubagents,
                progressiveSubagentLoading,
              }),
              ...(supportsSubagents &&
                subagentLoadBalancingChanged && {
                  subagentLoadBalancing: effectiveSubagentLoadBalancing,
                }),
            }),
          },
        });
        savedAgentId = updated?.id ?? agent.id;
        // Auto-mode exclusions (full-replace PUT; no-op when unchanged). Runs
        // AFTER the agent update so that when accessAllTools flips Custom→Auto,
        // the backend's switch-time pre-fill lands first and this full replace
        // is the authoritative last write of the set the user saw and edited.
        if (!isBuiltIn) {
          await agentToolExclusionsEditorRef.current?.saveChanges();
        }
        updateConfirmed = !!updated?.id;
      } else {
        // Create new agent
        const created = await createAgent.mutateAsync({
          ...(agentType !== "llm_proxy" && {
            initialGrants: initialGrants.map(({ subject, actions }) => ({
              subject,
              actions,
            })),
          }),
          name: trimmedName,
          icon: icon || null,
          agentType: agentType,
          ...(normalizedDescription !== undefined && {
            description: normalizedDescription,
          }),
          ...(isInternalAgent && {
            systemPrompt: trimmedSystemPrompt || null,
            ...accountPair,
            modelPoolId: agentModelPoolId,
            autoRouterId: agentAutoRouterId,
            suggestedPrompts: validSuggestedPrompts,
            ...(activationSkillPolicy && { activationSkillPolicy }),
          }),
          // Omitted, not null, while the field holds no value: the selector
          // hides itself when the org offers no choice, and null would pin the
          // new agent to the Default environment instead of letting the backend
          // resolve the org's configured landing environment for its type.
          ...(supportsEnvironment &&
            environmentId !== undefined && { environmentId }),
          ...(isInternalAgent && networkPolicy && { networkPolicy }),
          ...(isInternalAgent && runtimeNamespace && { runtimeNamespace }),
          ...(isInternalAgent && runtimeNodePool && { runtimeNodePool }),
          ...(supportsIdentityProvider && {
            identityProviderId: identityProviderId || null,
          }),
          knowledgeBaseIds: knowledgeBaseIds,
          connectorIds: connectorIds,
          toolExposureMode,
          missingCredentialBehavior,
          accessAllTools,
          ...(supportsSubagents && {
            accessAllSubagents,
            progressiveSubagentLoading,
            ...(effectiveSubagentLoadBalancing && {
              subagentLoadBalancing: effectiveSubagentLoadBalancing,
            }),
          }),
          labels: updatedLabels,
          ...(agentType === "mcp_gateway" && {
            passthroughHeaders:
              passthroughHeaders.length > 0 ? passthroughHeaders : null,
          }),
          ...(agentRuntimeEnabled && {
            runtime: runtimeToSave,
            ...(runtimeToSave &&
              runtimeOptions.length > 0 && { runtimeOptions }),
          }),
        });
        if (!created) return false;
        savedAgentId = created?.id ?? "";

        // Everything picked on the wizard's other steps exists only on this
        // form until now; it is written against the new id, and if any of it
        // is refused the record is deleted again rather than left half set
        // up behind a page that has already said "created".
        if (savedAgentId) {
          try {
            await agentToolsEditorRef.current?.saveChanges({
              agentId: savedAgentId,
              resourceLabel: agentTypeDisplayName[agentType] || "resource",
            });
            // Auto-mode exclusions configured before the agent existed.
            await agentToolExclusionsEditorRef.current?.saveChanges({
              agentId: savedAgentId,
            });
            // Hooks staged before the agent existed.
            await agentHooksEditorRef.current?.saveChanges({
              agentId: savedAgentId,
            });
            // Delegations and disabled subagents: the server wrote the new
            // record's empty defaults, so only a set
            // that differs from those is worth a write.
            if (supportsSubagents && delegationTargetIdsToSave.length > 0) {
              await syncDelegations.mutateAsync({
                agentId: savedAgentId,
                targetAgentIds: delegationTargetIdsToSave,
              });
            }
            const createdExclusions: string[] = [];
            if (
              supportsSubagents &&
              hasUnsavedChanges(
                [...createdExclusions].sort(),
                [...disabledSubagentIdsToSave].sort(),
              )
            ) {
              await syncSubagentExclusions.mutateAsync({
                agentId: savedAgentId,
                exclusions: { excludedSubagentIds: disabledSubagentIdsToSave },
              });
            }
            // A new agent starts with nothing disabled, so only a non-empty
            // set is worth a write.
            if (disabledKnowledgeSourceIds.length > 0) {
              await syncKnowledgeSourceExclusions.mutateAsync({
                agentId: savedAgentId,
                exclusions: {
                  excludedConnectorIds: disabledKnowledgeSourceIds,
                },
              });
            }
            await savePublishedSkills(savedAgentId);
            if (identityBindingsToSave.length > 0) {
              await replaceIdentityBindings.mutateAsync({
                agentId: savedAgentId,
                bindings: identityBindingsToSave,
              });
            }
            // Channels picked on the wizard's messaging step, which had no id
            // to be written against until a moment ago.
            if (channelAssignmentsDirty) {
              const saveChannelAssignments = channelAssignmentsSaveRef.current;
              if (
                saveChannelAssignments &&
                !(await saveChannelAssignments({ agentId: savedAgentId }))
              ) {
                throw new Error("The messaging channels could not be assigned");
              }
            }
          } catch (error) {
            await deleteAgent.mutateAsync(savedAgentId);
            throw error;
          }
        }

        toast.success(getSuccessMessage(agentType, false));
        // Notify parent about creation (for opening connection dialog, etc.)
        if (onCreated && created) {
          onCreated({
            id: created.id,
            name: created.name,
            hasRuntime: created.runtime != null,
          });
        }
      }

      // Sync delegations only when the target set actually changed (skip for
      // built-in agents). Re-sending the unchanged set on every save produced a
      // spurious no-op agent.updated audit record.
      //
      // Edit mode only: `AgentModel.create` writes a new agent's subagent
      // defaults itself, and these editors live on a later wizard step anyway,
      // so on create both sets are still their untouched defaults.
      if (
        agent &&
        supportsSubagents &&
        !isBuiltIn &&
        savedAgentId &&
        hasUnsavedChanges(
          [...currentDelegations.map((d) => d.id)].sort(),
          [...delegationTargetIdsToSave].sort(),
        )
      ) {
        await syncDelegations.mutateAsync({
          agentId: savedAgentId,
          targetAgentIds: delegationTargetIdsToSave,
        });
      }

      // External agents follow the same Save/Cancel lifecycle as local
      // subagents. The successful read is required because this endpoint is a
      // full replace; a failed GET must never turn into an empty write.
      if (
        agent &&
        supportsSubagents &&
        !isBuiltIn &&
        savedAgentId &&
        a2aDelegationsLoaded &&
        hasUnsavedChanges(
          currentA2aDelegations
            .map((assignment) => assignment.connectionId)
            .sort(),
          [...selectedA2aConnectionIds].sort(),
        )
      ) {
        await syncA2aDelegations.mutateAsync({
          agentId: savedAgentId,
          connectionIds: selectedA2aConnectionIds,
        });
      }

      // Persist the Auto-mode disabled-subagents set only when it changed (same
      // no-op-audit reasoning as delegations, and edit-mode-only for the same
      // reason). Skipped for built-ins.
      if (
        agent &&
        supportsSubagents &&
        !isBuiltIn &&
        savedAgentId &&
        hasUnsavedChanges(
          [...(currentSubagentExclusions?.excludedSubagentIds ?? [])].sort(),
          [...disabledSubagentIdsToSave].sort(),
        )
      ) {
        await syncSubagentExclusions.mutateAsync({
          agentId: savedAgentId,
          exclusions: { excludedSubagentIds: disabledSubagentIdsToSave },
        });
      }

      // Persist the Auto-mode disabled-knowledge-sources set only when it
      // changed, for the same no-op-audit reason as the sets above. Not
      // skipped for built-ins: their knowledge surface is configured like any
      // other agent's.
      if (
        agent &&
        savedAgentId &&
        knowledgeSourceExclusionsLoaded &&
        hasUnsavedChanges(
          [
            ...(currentKnowledgeSourceExclusions?.excludedConnectorIds ?? []),
          ].sort(),
          [...disabledKnowledgeSourceIds].sort(),
        )
      ) {
        await syncKnowledgeSourceExclusions.mutateAsync({
          agentId: savedAgentId,
          exclusions: { excludedConnectorIds: disabledKnowledgeSourceIds },
        });
      }

      if (
        agent &&
        savedAgentId &&
        identityBindingsLoaded &&
        identityBindingsChanged
      ) {
        await replaceIdentityBindings.mutateAsync({
          agentId: savedAgentId,
          bindings: identityBindingsToSave,
        });
      }

      // Existing agents save policy changes through the revisioned endpoint.
      // Create carries the staged policy in the initial agent request above.
      if (agent) {
        if (showActivationSkills && !readOnly) {
          await agentActivationSkillsEditorRef.current?.saveChanges();
        }
        await savePublishedSkills(savedAgentId);
        // Last, so it is true of the whole save: the delegation, subagent and
        // skill writes above can each still be refused, and a toast before
        // them promised a save that had not happened yet.
        if (updateConfirmed) {
          toast.success(getSuccessMessage(agentType, true));
        }
        onSaved?.({ id: savedAgentId, name: trimmedName });
      }
      return true;
    } catch (error) {
      // Every write above rejects on failure, so nothing past the failure ran:
      // no success toast, no `onCreated`/`onSaved`, no follow-up writes.
      //
      // A write that reached the API has already had its refusal toasted by
      // the query layer, and repeating it here showed the user the same
      // sentence twice. What is left is the failures nothing has reported: the
      // tools editor's summary of an assignment the endpoint refused inside a
      // 200, and outright defects — those still need a line of their own.
      if (!isReportedApiError(error)) {
        toast.error(
          error instanceof Error && error.message
            ? error.message
            : `Failed to save ${agentTypeDisplayName[agentType] || "resource"}`,
        );
      }
      return false;
    } finally {
      setIsSaving(false);
    }
  }, [
    accountLockChanged,
    canLockAccount,
    runtimeWithOwnAccount,
    name,
    icon,
    description,
    systemPrompt,
    suggestedPrompts,
    labels,
    llmApiKeyId,
    llmModel,
    agentModelPoolId,
    llmSelectionChanged,
    identityProviderId,
    identityBindingsLoaded,
    identityBindingsChanged,
    identityBindingsToSave,
    replaceIdentityBindings,
    environmentId,
    environmentChanged,
    knowledgeBaseIds,
    connectorIds,
    initialGrants,
    agentType,
    agent,
    isBuiltIn,
    isInternalAgent,
    builtInAgentName,
    showConfigurationSections,
    showToolsSections,
    showAdvancedSections,
    showRuntimeSection,
    mountsAgentFields,
    deleteAgent,
    delegationTargetIdsToSave,
    currentDelegations,
    currentA2aDelegations,
    selectedA2aConnectionIds,
    a2aDelegationsLoaded,
    currentSubagentExclusions,
    disabledSubagentIdsToSave,
    updateAgent,
    createAgent,
    syncDelegations,
    syncA2aDelegations,
    syncSubagentExclusions,
    currentKnowledgeSourceExclusions,
    disabledKnowledgeSourceIds,
    knowledgeSourceExclusionsLoaded,
    syncKnowledgeSourceExclusions,
    showSkills,
    showActivationSkills,
    readOnly,
    skillsLoaded,
    accessAllSkills,
    assignedSkillIds,
    excludedSkillIds,
    mcpSkillKeys,
    savedMcpSkillKeys,
    currentSkillAssignments,
    currentSkillExclusions,
    syncSkills,
    syncSkillExclusions,
    onCreated,
    onSaved,
    supportsIdentityProvider,
    passthroughHeaders,
    showGitHubActionsAccess,
    githubActionsAccess,
    githubActionsAccessChanged,
    effectiveSubagentLoadBalancing,
    subagentLoadBalancingChanged,
    networkPolicy,
    networkPolicyChanged,
    runtimeNamespace,
    runtimeNamespaceChanged,
    runtimeNodePool,
    runtimeNodePoolChanged,
    toolExposureMode,
    missingCredentialBehavior,
    accessAllTools,
    accessAllSubagents,
    progressiveSubagentLoading,
    supportsEnvironment,
    supportsSubagents,
    agentRuntimeEnabled,
    runtimeEditable,
    canConfigureRuntime,
    runtime,
    runtimeOptions,
    channelAssignmentsDirty,
    isClaudeCodeRuntime,
    supportsClaudeCodeSubscription,
    runtimeHasLocalChanges,
    planModelsChanged,
    agentAutoRouterId,
    connectionLockedByRuntime,
    companyModelId,
    runtimeFixedModelId,
    companyPairUnused,
  ]);

  const handleSave = useCallback(async () => {
    if (!name.trim()) {
      toast.error("Name is required");
      return;
    }
    if (
      !requiredSubscriptionSatisfied ||
      needsRuntimeContainer ||
      runtimeModelIncompatibility ||
      accountLockProblem ||
      noAccountWay
    ) {
      toast.error("Complete the runtime setup before saving");
      return;
    }
    if (llmSelectionBlocksSave) {
      toast.error(
        companyKeyId
          ? "Select a model for the selected API key"
          : "Select an API key for the selected model",
      );
      return;
    }
    // Edit mode writes the assignments first, against an id that already
    // exists. On create there is no id yet, so `performSave` writes them after
    // the record lands, under the same rollback as the other staged editors.
    if (agent && channelAssignmentsDirty) {
      const saveChannelAssignments = channelAssignmentsSaveRef.current;
      if (!saveChannelAssignments) {
        toast.error(
          "Messaging channels are not ready. Wait for the channel list to load. Then save again.",
        );
        return;
      }
      setIsSaving(true);
      if (!(await saveChannelAssignments())) {
        setIsSaving(false);
        return;
      }
    }
    await performSave();
  }, [
    agent,
    name,
    llmSelectionBlocksSave,
    requiredSubscriptionSatisfied,
    needsRuntimeContainer,
    runtimeModelIncompatibility,
    accountLockProblem,
    noAccountWay,
    companyKeyId,
    channelAssignmentsDirty,
    performSave,
  ]);

  const conflictingToolCount = environmentConflicts.conflictingToolIds.length;
  const removeConflictingToolsLabel = `Remove ${conflictingToolCount} incompatible tool${
    conflictingToolCount === 1 ? "" : "s"
  }`;

  // Clearing the conflict is two writes, and only the first one is undoable by
  // simply not saving: if the unassign fails there is nothing to save around,
  // and if it lands but the agent update does not, the tools are gone whatever
  // the user does next — so say so rather than leave them to rediscover it.
  const handleRemoveEnvironmentConflicts = useCallback(async () => {
    if (!(await environmentConflicts.removeConflictingTools())) return;
    if (await performSave()) return;
    toast.warning(
      "The incompatible tools were removed, but the environment change was not saved. Try saving again.",
    );
    refetchAgent();
  }, [environmentConflicts, performSave, refetchAgent]);

  // Detect unsaved edits so any close path (Esc, backdrop, the X button, or the
  // Cancel button) prompts before discarding. Covers every form field held here
  // plus delegations and Auto-mode tool exclusions; per-tool selections live in
  // the tools editor child and are not part of this check (the All-tools/Custom
  // switch below is, though).
  const currentSnapshot = buildAgentFormSnapshot({
    name,
    icon,
    description,
    systemPrompt,
    suggestedPrompts,
    assignedTeamIds,
    assignedUserIds,
    labels,
    llmApiKeyId,
    llmModel,
    modelPoolId,
    autoRouterId,
    identityProviderId,
    environmentId,
    networkPolicy,
    runtimeNamespace,
    runtimeNodePool,
    knowledgeBaseIds,
    connectorIds,
    scope,
    initialGrants,
    passthroughHeaders,
    githubActionsAccess,
    subagentLoadBalancing,
    toolExposureMode,
    missingCredentialBehavior,
    accessAllTools,
    accessAllSubagents,
    progressiveSubagentLoading,
    runtime,
    runtimeOptions,
  });
  const isDirty =
    !readOnly &&
    initialSnapshotRef.current !== null &&
    (hasUnsavedChanges(initialSnapshotRef.current, currentSnapshot) ||
      channelAssignmentsDirty ||
      hasPendingToolChanges ||
      (identityBindingsLoaded && identityBindingsChanged) ||
      activationSkillsDirty ||
      hasUnsavedChanges(
        [...currentDelegations.map((delegate) => delegate.id)].sort(),
        [...selectedDelegationTargetIds].sort(),
      ) ||
      (a2aDelegationsLoaded &&
        hasUnsavedChanges(
          currentA2aDelegations
            .map((assignment) => assignment.connectionId)
            .sort(),
          [...selectedA2aConnectionIds].sort(),
        )) ||
      // Disabled subagents load async, so they're diffed against the fetched
      // baseline (same pattern as delegations above).
      hasUnsavedChanges(
        [...(currentSubagentExclusions?.excludedSubagentIds ?? [])].sort(),
        [...disabledSubagentIds].sort(),
      ) ||
      // Same for the Auto-mode disabled-knowledge-sources set.
      hasUnsavedChanges(
        [
          ...(currentKnowledgeSourceExclusions?.excludedConnectorIds ?? []),
        ].sort(),
        [...disabledKnowledgeSourceIds].sort(),
      ) ||
      // Auto-mode exclusions load async, so they're diffed against the
      // baseline the editor reports (same pattern as delegations above)
      // rather than the open-time snapshot.
      (exclusionsState !== null &&
        hasUnsavedChanges(exclusionsState.initial, exclusionsState.current)) ||
      // Published skills load async too, so all three are diffed against their
      // fetched baselines rather than the open-time snapshot — and only once
      // those baselines exist, so a failed read is never mistaken for an edit.
      (showSkills &&
        skillsLoaded &&
        (hasUnsavedChanges(
          [...(currentSkillAssignments?.skillIds ?? [])].sort(),
          [...assignedSkillIds].sort(),
        ) ||
          (currentSkillAssignments?.accessAllSkills ?? false) !==
            accessAllSkills ||
          hasUnsavedChanges(savedMcpSkillKeys, [...mcpSkillKeys].sort()) ||
          hasUnsavedChanges(
            [...(currentSkillExclusions?.excludedSkillIds ?? [])].sort(),
            [...excludedSkillIds].sort(),
          ))));
  useEffect(() => {
    onDirtyChange?.(isDirty);
    // The page outlives the form: a wizard step that unmounts with edits still
    // in it would otherwise leave the host guarding navigation away from a
    // form that is no longer there.
    return () => onDirtyChange?.(false);
  }, [isDirty, onDirtyChange]);

  const canSubmit =
    !!name.trim() &&
    !isSaving &&
    !createAgent.isPending &&
    !updateAgent.isPending &&
    (!showActivationSkills || readOnly || activationSkillsReady) &&
    requiredSubscriptionSatisfied &&
    !llmSelectionBlocksSave &&
    !needsRuntimeContainer &&
    !runtimeModelIncompatibility &&
    !accountLockProblem &&
    !noAccountWay &&
    (!runtimeHasLocalChanges || canConfigureRuntime === true) &&
    mcpEnvConflicts.length === 0 &&
    !environmentConflicts.blocksSave &&
    !(showGitHubActionsAccess && gitHubActionsAccessError(githubActionsAccess));
  const footerState: AgentFormFooterState = {
    formId,
    isCreate: !agent,
    isSaving: isSaving || createAgent.isPending || updateAgent.isPending,
    isDirty,
    canSubmit,
    readOnly,
    hasRuntime: runtime !== null,
  };
  // Keep the popover portaled: choosing a credential changes the model control
  // while Radix closes its focus scope, and reconciling both in the form tree
  // can repeatedly detach and reattach the scope's composed refs.
  const providerKeyControl = (
    <>
      <LlmProviderApiKeyDropdown
        availableKeys={availableApiKeys}
        selectedApiKeyId={llmApiKeyId}
        open={apiKeySelectorOpen}
        onOpenChange={setApiKeySelectorOpen}
        onSelectKey={(keyId) => {
          cancelPendingCreatedKeySelection();
          setModelPoolId(null);
          setAutoRouterId(null);
          handleLlmApiKeyChange(keyId);
          setApiKeySelectorOpen(false);
        }}
        pools={runtime ? modelPools.filter(runtimePoolFilter) : modelPools}
        selectedPoolId={agentModelPoolId}
        onSelectPool={(poolId) => {
          cancelPendingCreatedKeySelection();
          pendingModelAutoSelectionRef.current = null;
          setModelPoolId(poolId);
          setAutoRouterId(null);
          setLlmApiKeyId(null);
          setLlmModel(null);
          lastAutoSelectedProviderRef.current = null;
          setApiKeySelectorOpen(false);
        }}
        autoRouters={[
          ...offeredAutoRouters,
          // A saved router that is no longer offered stays listed as the
          // selection, so the reader can see it and move off it.
          ...(agentAutoRouterId &&
          !offeredAutoRouters.some((router) => router.id === agentAutoRouterId)
            ? [
                {
                  id: agentAutoRouterId,
                  label: agentAutoRouter?.label ?? "Auto",
                  description: agentAutoRouter?.description,
                },
              ]
            : []),
        ].map((router) => ({
          id: router.id,
          label: router.label,
          description: router.description,
          selected: router.id === agentAutoRouterId,
          onSelect: () => {
            cancelPendingCreatedKeySelection();
            pendingModelAutoSelectionRef.current = null;
            setAutoRouterId(router.id);
            setModelPoolId(null);
            setLlmApiKeyId(null);
            setLlmModel(null);
            lastAutoSelectedProviderRef.current = null;
            setApiKeySelectorOpen(false);
          },
        }))}
        onAddApiKey={onAddApiKey}
        currentProvider={currentLlmProvider ?? undefined}
        providerFilter={apiKeyProviderFilter}
        triggerVariant="button"
        triggerClassName="h-8 max-w-[250px] text-xs"
        popoverClassName="w-96"
        searchPlaceholder="Search API keys..."
        allowOrganizationDefault={
          !!agent || !isClaudeCodeRuntime || usesClaudeSubscription
        }
        organizationDefaultSelected={
          !llmApiKeyId && !agentModelPoolId && !agentAutoRouterId
        }
        organizationDefaultDescription={
          organizationDefaultModel.label ?? undefined
        }
        onSelectOrganizationDefault={() => {
          cancelPendingCreatedKeySelection();
          setModelPoolId(null);
          setAutoRouterId(null);
          setLlmApiKeyId(null);
          setLlmModel(null);
          lastAutoSelectedProviderRef.current = null;
          setApiKeySelectorOpen(false);
        }}
      />
      {createApiKeyDialog}
    </>
  );
  // A new agent of someone who may choose its accounts, on a runtime that
  // says what it runs.
  const newAgentChoosesAccount =
    !agent &&
    !!runtime &&
    agentRuntimeEnabled &&
    canLockAccount &&
    // Not before the runtime has said whether it names an account: the
    // start depends on it.
    runtimeAccountsKnown &&
    !claudeSubscriptionUndeclared;
  // Which ways are open, and with them the agent's own setting: a Claude
  // agent locked to subscriptions drops its connection, one locked to company
  // keys runs on its connection.
  const setAccountLock = (next: AgentAccountLock | null) => {
    if (!runtime || !canLockAccount) return;
    setAccountWaysCleared(false);
    if (!isClaudeCodeRuntime) {
      setAgentRuntime({ ...runtime, accountLock: next });
      if (next === "subscription") {
        // Subscriptions alone need no connection: one that is set stays
        // stored for when the company card is ticked again. A new agent that
        // takes its creator's own subscription takes it again here.
        catalogSubscriptionAppliedRef.current = false;
      } else if (selectedApiKeyIsSubscription) {
        // The company option's connection is a company one. A personal
        // subscription the agent held for its subscription runs is not: the
        // company fields start empty.
        clearConnection();
      }
      return;
    }
    // A saved agent's first change of its ways remembers what it found, so
    // ticking back to those ways puts its own account back as it was: the
    // edit then changes nothing, and saves nothing.
    if (agent && !accountBeforeWaysRef.current) {
      accountBeforeWaysRef.current = {
        shownLock: shownAccountLock,
        runtime,
        llmApiKeyId,
        llmModel,
      };
    }
    const before = accountBeforeWaysRef.current;
    if (before && next === before.shownLock) {
      setAgentRuntime(restoreOwnClaudeAccount(runtime, before.runtime));
      // A lock to subscriptions dropped the connection; it comes back unless
      // another was picked meanwhile.
      if (!llmApiKeyId && before.llmApiKeyId) {
        pendingModelAutoSelectionRef.current = null;
        setLlmApiKeyId(before.llmApiKeyId);
        setLlmModel(before.llmModel);
      }
      return;
    }
    setAgentRuntime({
      ...runtime,
      accountLock: next,
      // Opening the subscription way declares Claude Code on a custom image.
      claudeCode: {
        ...runtime.claudeCode,
        authentication:
          next === "subscription"
            ? "subscription"
            : next
              ? "provider"
              : (runtime.claudeCode?.authentication ??
                (hasCompanyKey ? "provider" : "subscription")),
      },
      credentials: withoutClaudeTokenCredential(runtime.credentials),
    });
    // The agent's own connection stays stored under one its runtime fixes.
    if (next === "subscription" && !connectionLockedByRuntime) {
      clearConnection();
    }
  };
  const clearConnection = () => {
    handleLlmApiKeyChange(null);
    setLlmModel(null);
    setModelPoolId(null);
  };
  // Which cards a new agent starts on. Under the runtime's rule there is
  // nothing to start on: the cards show the kind the rule names, and no lock
  // of its own is named. A connection the runtime fixes starts the company
  // card alone. Otherwise a Claude agent starts on the Claude account its
  // runtime comes with, as that card alone: each person's subscription, which
  // is how the maintained runtime comes, or a company API key, which is what
  // a custom image ran every agent on. Any other runtime with a personal
  // subscription of its own starts ticked too, so a new agent can be created
  // at once and the cards say what its runs use: on that subscription, like
  // Claude Code, unless the subscription alone would hold Create back. Codex
  // on subscriptions alone takes its model from its creator's own ChatGPT:
  // a creator without one starts with both ways open, which needs none.
  // The company card's fields start empty in every case: nothing is picked
  // for the creator.
  const startingClaude = runtime
    ? startingClaudeAuthentication({ runtime, ruleKind: null })
    : undefined;
  const creatorSubscriptionKnown =
    availableApiKeysFetched || canReadLlmProviderApiKeys === false;
  const runtimeStartKind: AgentAccountLock | "both" | null = runtimeRuleKind
    ? null
    : connectionLockedByRuntime
      ? "key"
      : !isClaudeCodeRuntime
        ? !offeredSubscription
          ? null
          : !requiredSubscriptionKind
            ? "subscription"
            : !creatorSubscriptionKnown
              ? null
              : requiredSubscriptionKey
                ? "subscription"
                : "both"
        : startingClaude === "subscription"
          ? "subscription"
          : startingClaude === "provider"
            ? "key"
            : null;
  const startsOnRuntimeKind =
    newAgentChoosesAccount && !accountLockNamed && choosesAmongAccounts
      ? runtimeStartKind
      : null;
  useEffect(() => {
    if (startsOnRuntimeKind) {
      setAccountLock(
        startsOnRuntimeKind === "both" ? null : startsOnRuntimeKind,
      );
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- applied once per new agent, when its runtime says so
  }, [startsOnRuntimeKind]);
  // What the company card's two fields show. A connection the runtime fixes
  // shows by the name the rule gives: the reader may not be able to read the
  // connection itself. Its model's name comes from the rule too.
  const shownKeyName = connectionLockedByRuntime
    ? (runtimeAccounts?.keyName ??
      availableApiKeys.find((key) => key.id === runtimeFixedKeyId)?.name)
    : selectedApiKey?.name;
  const shownModelName = connectionLockedByRuntime
    ? runtimeFixedModelId
      ? (runtimeAccounts?.modelName ?? null)
      : (companyModelRow?.displayName ?? null)
    : (selectedLlmModelRow?.displayName ?? null);
  const shownModelProvider = connectionLockedByRuntime
    ? (companyModelRow?.provider ?? selectedKeyProvider ?? null)
    : (selectedLlmModelRow?.provider ?? selectedKeyProvider ?? null);
  const lockedConnection = connectionLockedByRuntime
    ? { name: shownKeyName ?? "", reason: LOCKED_IN.runtime }
    : null;
  // Said directly under the two fields: they are not the reader's to change.
  // One that no longer works says that instead, and who can put it right.
  // The Copilot CLI's connection is an enterprise plan, and is called one.
  const fixedConnectionWord = isCopilotRuntime ? "plan" : "connection";
  const runtimeLockNote =
    !connectionLockedByRuntime ? null : fixedAccountMissing ? (
      <AccountSectionError>
        {fixedAccountMissing === "connection"
          ? `The ${fixedConnectionWord} this runtime fixes no longer works. Ask someone who can configure the runtime to choose another.`
          : "The model this runtime fixes no longer works. Ask someone who can configure the runtime to choose another."}
      </AccountSectionError>
    ) : fixedModelsEmpty ? (
      <AccountSectionError>
        {`The ${fixedConnectionWord} this runtime fixes has no model the runtime can run. Ask someone who can configure the runtime to choose another.`}
      </AccountSectionError>
    ) : (
      <p className="text-xs text-muted-foreground">
        {runtimeFixes === "connection-and-model"
          ? `An admin locked this ${fixedConnectionWord} and model.`
          : `An admin locked this ${fixedConnectionWord}.`}
      </p>
    );
  // The company card's connection is a company one. A personal subscription
  // an agent holds for its subscription runs is not: the fields show none.
  const companyConnectionId =
    selectedApiKeyIsSubscription && !connectionLockedByRuntime
      ? null
      : companyKeyId;
  // What the two fields hold after a change. A connection the runtime fixes
  // is not the agent's to set: only the model follows.
  const changeCompanyAccount = (next: CompanyAccountChange) => {
    cancelPendingCreatedKeySelection();
    pendingModelAutoSelectionRef.current = null;
    lastAutoSelectedProviderRef.current = null;
    // A connection or a model picked or cleared here leaves the pool.
    setModelPoolId(null);
    if (!connectionLockedByRuntime) setLlmApiKeyId(next.llmApiKeyId ?? null);
    setLlmModel(next.modelId ?? null);
    // A runtime whose only account is the company key cannot stay locked to
    // subscriptions once it is given a connection: there is no option left
    // in the form to lift that lock with.
    if (
      next.llmApiKeyId &&
      !isClaudeCodeRuntime &&
      !offeredSubscription &&
      accountLock === "subscription"
    ) {
      setAccountLock(null);
    }
  };
  // A pool takes the place of the connection and the model. Leaving it for
  // the connection it starts on keeps that connection and its model.
  const changeModelPool = (poolId: string | null) => {
    cancelPendingCreatedKeySelection();
    pendingModelAutoSelectionRef.current = null;
    lastAutoSelectedProviderRef.current = null;
    setModelPoolId(poolId);
    if (poolId) {
      setLlmApiKeyId(null);
      setLlmModel(null);
    }
  };
  // What the runtime's rule fixes above the agent: the fields show it,
  // disabled, and the line under them speaks only of what is left.
  const fixedAboveAgent =
    runtimeFixes === "connection-and-model" ||
    !!fixedAccountMissing ||
    fixedModelsEmpty
      ? ("both" as const)
      : runtimeFixes;
  // With nothing set for the company API key at any level, a run uses the
  // organization's default model, and one this runtime cannot run counts as
  // none: each person then has a connection to pick before they can run the
  // agent. Whoever builds it learns that here, under the empty fields, since
  // setting a connection spares everyone the pick. The form knows the
  // organization's default, not what the API resolves for each person, so it
  // holds no save back for it: a save the API refuses is shown by the write,
  // and has its reason beside the fields.
  // Only where it is news: beside each person's own subscription their runs
  // need no connection, and with no company connection to pick the fields
  // already say so.
  const defaultModelCannotRun =
    !!runtime &&
    runtimeCards &&
    companyWayOpen &&
    !subscriptionWayOpen &&
    !connectionLockedByRuntime &&
    !companyConnectionId &&
    !agentModelPoolId &&
    !noCompanyConnection({
      keys: availableApiKeys,
      apiKeyId: null,
      runsOn: companyProviderFilter,
    }) &&
    !usesClaudeSubscription &&
    !!organizationDefaultModel.model &&
    !getAgentRuntimeModelCompatibility({
      inferenceProtocol: runtime.inferenceProtocol,
      runtimeCommand: runtime.command,
      provider: organizationDefaultModel.model.provider,
      modelId: organizationDefaultModel.model.id,
      supportedEndpoints:
        organizationDefaultModel.model.capabilities?.supportedEndpoints,
    }).compatible;
  // A connection an agent saved before people could choose its account
  // stores without a model runs as it always did: the organization's default
  // model runs, on this connection only where it serves that model.
  const savedConnectionLine =
    !!agent &&
    !accountLockNamed &&
    !runtimeRuleKind &&
    !connectionLockedByRuntime &&
    !!companyConnectionId &&
    !!selectedKeyProvider &&
    !companyModelId
      ? organizationDefaultModel.model
        ? organizationDefaultModel.model.provider !== selectedKeyProvider
          ? `This connection is not used: every run uses the organization's default model, ${organizationDefaultModel.model.displayName}. Pick a model to run on this connection.`
          : null
        : "Every run uses the best available model, on this connection only where it serves that model. Pick a model to run on this connection."
      : null;
  // The company key way's connection and model: the fields a runtime's own
  // settings show, one level down. Both are optional. What is set is fixed
  // for every run; what is left empty is each person's to pick.
  const companyConnectionControl = (
    <>
      <CompanyAccountFields
        level="agent"
        keys={availableApiKeys}
        apiKeyId={companyConnectionId}
        apiKeyName={shownKeyName}
        runsOn={companyProviderFilter}
        claude={isClaudeCodeRuntime}
        modelId={companyConnectionId ? companyModelId : null}
        modelName={shownModelName}
        modelProvider={shownModelProvider}
        modelFilter={runtimeModelFilter}
        models={fixedConnectionModels ?? undefined}
        onAddApiKey={onAddApiKey}
        disabled={
          readOnly ||
          accountPairLockedForViewer ||
          // A Claude agent's connection belongs with its runtime: someone
          // who may not use that runtime does not change it.
          (isClaudeCodeRuntime && canConfigureRuntime !== true)
        }
        lockedConnection={lockedConnection}
        modelLocked={modelLockedByRuntime}
        modelLockedReason={LOCKED_IN.runtime}
        fixedAbove={fixedAboveAgent}
        between={runtimeLockNote}
        line={savedConnectionLine}
        onChange={changeCompanyAccount}
        modelPoolId={agentModelPoolId}
        // The Copilot CLI's connection is a plan, which no pool holds.
        onModelPoolChange={
          connectionLockedByRuntime || isCopilotRuntime
            ? undefined
            : changeModelPool
        }
        poolFilter={runtimePoolFilter}
      />
      {defaultModelCannotRun && (
        <InlineNotice role="status" aria-live="polite" variant="warning" plain>
          <InfoIcon aria-hidden="true" />
          <InlineNoticeText>
            The organization&apos;s default model,{" "}
            {organizationDefaultModel.model?.displayName}, cannot run on this
            runtime. Each person must pick a connection, unless you set one
            here.
          </InlineNoticeText>
        </InlineNotice>
      )}
      {createApiKeyDialog}
    </>
  );
  // The agent set to an auto router, or following an organization default
  // that is one.
  const autoRoutedTiers = agentAutoRouterId
    ? (agentAutoRouter?.tiers ?? null)
    : agentModelPoolId
      ? null
      : organizationDefaultModel.autoRoutedTiers;
  const autoRoutedLabel = agentAutoRouterId
    ? agentAutoRouter?.label
    : (organizationDefaultModel.label ?? undefined);
  const defaultModelPlaceholder = organizationDefaultModel.label ?? undefined;
  const modelControl = (
    <>
      {!llmApiKeyId ? (
        autoRoutedTiers ? (
          <AutoRoutedModelTrigger
            tiers={autoRoutedTiers}
            label={autoRoutedLabel}
          />
        ) : (
          <TooltipProvider delayDuration={300}>
            <Tooltip>
              <TooltipTrigger asChild>
                <div
                  // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- the selector inside is disabled, so this wrapper takes focus to open the tooltip with the full default name
                  tabIndex={0}
                  className="rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ModelSelector
                    selectedModel=""
                    onModelChange={() => {}}
                    disabled
                    variant="outline"
                    enabled={false}
                    placeholder={defaultModelPlaceholder}
                  />
                </div>
              </TooltipTrigger>
              <TooltipContent
                side="bottom"
                align="start"
                className="w-max max-w-xs text-left text-xs text-wrap"
              >
                {/* The placeholder truncates, so the full name lives here. */}
                {defaultModelPlaceholder &&
                  defaultModelPlaceholder ===
                    organizationDefaultModel.label && (
                    <p className="font-medium">{defaultModelPlaceholder}</p>
                  )}
                <p className="text-muted-foreground">
                  Add a provider API key to pick a model.
                </p>
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        )
      ) : (
        <ModelSelector
          selectedModel={llmModel || ""}
          placeholder="Select a model"
          onModelChange={(modelId) => handleLlmModelChange(modelId)}
          onClear={() => {
            setLlmModel(null);
            setLlmApiKeyId(null);
            lastAutoSelectedProviderRef.current = null;
          }}
          variant="outline"
          apiKeyId={llmApiKeyId}
          enabled={!!canReadLlmModels}
          modelFilter={runtime ? runtimeModelFilter : undefined}
          // AgentForm already owns deferred key-to-model selection so it can
          // wait for the provider catalog and enforce runtime compatibility.
          suppressAutoSelect
          fallbackModelName={selectedLlmModelRow?.displayName}
          unavailableModelHeading={
            runtime ? "Current model (unavailable)" : undefined
          }
          // A pool is picked with the key; a model picked here is never pooled.
          markPooledModels={!!runtime}
        />
      )}
    </>
  );

  // The accounts of a runtime other than Claude Code, as options: its
  // personal subscription where it has one, and its company accounts.
  const toggleAccountOption = (way: AccountWay) => {
    // A tick with nothing selected opens that way alone.
    if (noAccountWay) {
      setAccountLock(lockToWay(way));
      return;
    }
    const next = toggleAccountWay(shownAccountLock, way);
    if (next === "none") setAccountWaysCleared(true);
    else setAccountLock(next);
  };
  // The Copilot CLI's company way is open on every plan, or on the one that
  // is fixed, as in its runtime's settings: a plan ticked alone is fixed for
  // every run, and all of them ticked leave the plan to each person.
  const fixedPlanId = isCopilotRuntime
    ? copilotPlanCards.find((plan) => plan.id === companyKeyId)?.id
    : undefined;
  const plansOpen = copilotPlansOpen({
    companyWayOpen,
    fixedPlanId,
  });
  const clickPlan = (planId: string) => {
    const open = copilotPlansAfterClick({
      planIds: copilotPlanCards.map((plan) => plan.id),
      open: plansOpen,
      planId,
    });
    const next = copilotAccountsFor({
      subscription: subscriptionWayOpen,
      open,
      fixedPlanId,
      modelId: llmModel ?? undefined,
    });
    // Under the runtime's rule the kind is not the agent's to change: only
    // the plan follows a click.
    if (next.lock === "none") {
      if (canLockAccount) setAccountWaysCleared(true);
      return;
    }
    if (canLockAccount && (noAccountWay || next.lock !== shownAccountLock)) {
      setAccountLock(next.lock);
    }
    // A plan's model stays with it: the one set for a plan that is now
    // fixed is the agent's own, and the fixed plan's own becomes the one set
    // for it once every plan is open.
    changeCompanyAccount({
      llmApiKeyId: next.llmApiKeyId,
      modelId:
        next.modelId ??
        (next.llmApiKeyId
          ? runtime?.connectionModels?.[next.llmApiKeyId]
          : undefined),
    });
    const planModels = planModelsAfterClick({
      models: runtime?.connectionModels,
      open,
      fixedPlanId,
      fixedModelId: llmModel ?? undefined,
    });
    setAgentRuntime(
      (current) => current && withPlanModels(current, planModels),
    );
  };
  const companyAccountOptions: AccountOption[] = isCopilotRuntime
    ? copilotPlanCards.map((plan) => {
        const checked = plansOpen === "all" || plansOpen === plan.id;
        // The plan is the connection, so only its model is picked here. A
        // plan that is fixed, or the only one, holds the agent's own model.
        // Where several plans are left to each person, each holds the model
        // set for it.
        const holdsModel =
          checked && (fixedPlanId === plan.id || copilotPlanCards.length === 1);
        // A model the runtime sets for the plan holds for every agent on
        // it: shown, and not this agent's to change.
        const runtimePlanModelId = connectionLockedByRuntime
          ? null
          : (runtimeAccounts?.connectionModels?.[plan.id] ?? null);
        const planModelId =
          runtimePlanModelId ?? runtime?.connectionModels?.[plan.id] ?? null;
        const planModel = planModelId ? modelRow(planModelId) : null;
        const planModelName =
          planModel?.displayName ??
          (runtimePlanModelId
            ? (runtimeAccounts?.connectionModelNames?.[plan.id] ?? null)
            : null);
        const planModelLockNote = runtimePlanModelId ? (
          <p
            key={`${plan.id}-model-lock`}
            className="text-xs text-muted-foreground"
          >
            An admin locked this model.
          </p>
        ) : undefined;
        return {
          ...plan,
          checked,
          onToggle: () => clickPlan(plan.id),
          children: !checked ? undefined : !holdsModel ? (
            <CompanyAccountFields
              level="agent"
              amongSeveral
              keys={availableApiKeys}
              apiKeyId={plan.id}
              runsOn={apiKeyProviderFilter}
              connectionFixed
              modelId={planModelId}
              modelName={planModelName}
              modelProvider={planModel?.provider ?? "github-copilot"}
              modelFilter={runtimeModelFilter}
              modelLocked={!!runtimePlanModelId}
              modelLockedReason={LOCKED_IN.runtime}
              between={planModelLockNote}
              disabled={readOnly || accountPairLockedForViewer}
              onChange={(next) =>
                setAgentRuntime(
                  (current) =>
                    current &&
                    withPlanModel(current, plan.id, next.modelId ?? null),
                )
              }
            />
          ) : (
            <CompanyAccountFields
              level="agent"
              keys={availableApiKeys}
              apiKeyId={plan.id}
              runsOn={apiKeyProviderFilter}
              connectionFixed
              modelId={runtimePlanModelId ?? companyModelId}
              modelName={runtimePlanModelId ? planModelName : shownModelName}
              modelProvider={shownModelProvider ?? planModel?.provider ?? null}
              modelFilter={runtimeModelFilter}
              models={fixedConnectionModels ?? undefined}
              disabled={readOnly || accountPairLockedForViewer}
              modelLocked={modelLockedByRuntime || !!runtimePlanModelId}
              modelLockedReason={LOCKED_IN.runtime}
              fixedAbove={fixedAboveAgent === "both" ? "both" : null}
              between={runtimeLockNote ?? planModelLockNote}
              // A model needs its plan named, so picking one fixes the plan
              // with it. Clearing it leaves the plan as it was.
              onChange={(next) =>
                changeCompanyAccount({
                  llmApiKeyId: next.modelId ? plan.id : fixedPlanId,
                  modelId: next.modelId,
                })
              }
            />
          ),
        };
      })
    : [
        {
          id: "provider",
          ...companyApiKeyCard(appName),
          checked: companyWayOpen,
          onToggle: () => toggleAccountOption("provider"),
          children: companyConnectionControl,
        },
      ];
  const subscriptionCard = isClaudeCodeRuntime
    ? CLAUDE_SUBSCRIPTION_CARD
    : offeredSubscriptionKind
      ? personalSubscriptionCard(offeredSubscriptionKind)
      : null;
  // The cards of the agent's accounts. Under the runtime's rule only the
  // kind it names has one: the other kind is not this runtime's to offer,
  // so it is not shown, as on a runtime that has one kind of account. A
  // lone card is always on and has no box to tick.
  const runtimeAccountOptions: AccountOption[] =
    runtimeRuleKind === "subscription"
      ? subscriptionCard
        ? [
            {
              id: "subscription",
              ...subscriptionCard,
              checked: true,
              onToggle: () => {},
            },
          ]
        : []
      : [
          ...(subscriptionCard && !runtimeRuleKind
            ? [
                {
                  id: "subscription",
                  ...subscriptionCard,
                  checked: subscriptionWayOpen,
                  onToggle: () => toggleAccountOption("subscription"),
                },
              ]
            : []),
          ...companyAccountOptions,
        ];

  const modelAttention = noAccountWay
    ? undefined
    : usesClaudeSubscription
      ? undefined
      : !requiredSubscriptionSatisfied
        ? "Connect your ChatGPT subscription before creating the agent"
        : fixedAccountMissing && companyWayOpen
          ? `The ${fixedAccountMissing} this runtime fixes no longer works`
          : !hasCompleteLlmSelection
            ? llmApiKeyId
              ? "Select a model for the selected provider"
              : "Select a provider for the selected model"
            : runtimeModelIncompatibility || undefined;
  // What the company card's fields amount to, in the row's few words: the
  // names of what is set, and whose the rest is to pick.
  const companySummary = !companyConnectionId
    ? `Each person's ${fixedConnectionWord} and model`
    : `${shownKeyName ?? `No ${fixedConnectionWord}`}, ${shownModelName ?? (modelLockedByRuntime ? "no model" : "each person's model")}`;
  const modelSummary = usesClaudeSubscription
    ? "Each person's Claude subscription"
    : requiredSubscription
      ? `${requiredSubscription.label}. ${requiredSubscriptionSatisfied ? "Connected" : "Not connected yet"}`
      : // The subscription the runtime's rule or agent lock names, whatever
        // the agent stores.
        (runtimeRuleKind === "subscription" ||
            accountLock === "subscription") &&
          offeredSubscriptionKind
        ? personalSubscriptionCard(offeredSubscriptionKind).title
        : agentAutoRouterId
          ? (agentAutoRouter?.label ?? "Auto")
          : agentModelPoolId
            ? `Model pool ${agentModelPool?.name ?? ""}`.trim()
            : runtimeCards
              ? companySummary
              : `${selectedApiKey?.name ?? "Organization default key"}, ${selectedLlmModelRow?.displayName ?? (llmApiKeyId ? "Select a model" : (organizationDefaultModel.label ?? "default model"))}`;
  const modelBlock = (
    <div className="space-y-2">
      {(agent || !isInternalAgent || !agentRuntimeEnabled) && (
        <Label>
          {isClaudeCodeRuntime || (runtime && agentRuntimeEnabled)
            ? "Credentials to use"
            : "Model"}
        </Label>
      )}
      {cannotReadLlmConfiguration && !isClaudeCodeRuntime ? (
        <Alert>
          <AlertDescription className="text-sm text-muted-foreground">
            You do not have permission to view LLM API keys or models. This
            agent will use the organization&apos;s default model configuration.
          </AlertDescription>
        </Alert>
      ) : (
        <>
          {requiredSubscription && !requiredSubscriptionSatisfied && (
            <Alert>
              <InfoIcon className="h-4 w-4" />
              <AlertTitle>{requiredSubscription.label} required</AlertTitle>
              <AlertDescription className="space-y-2">
                <p>
                  This maintained runtime uses your existing subscription and
                  does not fall back to usage-based API billing.
                </p>
                {!requiredSubscriptionKey && (
                  <Button type="button" variant="outline" size="sm" asChild>
                    <Link
                      href={`/llm/model-providers?connect=${requiredSubscriptionKind}`}
                      target="_blank"
                    >
                      {requiredSubscription.connect.signInTitle}
                    </Link>
                  </Button>
                )}
              </AlertDescription>
            </Alert>
          )}
          {!isClaudeCodeRuntime &&
            !agentModelPoolId &&
            (selectedApiKeyIsSubscription &&
            (!runtimeCards || subscriptionWayOpen) ? (
              <Alert>
                <InfoIcon className="h-4 w-4" />
                <AlertDescription>
                  Each person using this agent must connect their own
                  subscription account. No credential is shared.
                </AlertDescription>
              </Alert>
            ) : !selectedApiKeyIsSubscription &&
              selectedApiKey &&
              selectedApiKey.scope !== "org" &&
              (!runtimeCards || companyWayOpen) ? (
              <p className="text-sm text-muted-foreground">
                <span>
                  Selected key will be available to everyone who has access to
                  this agent.
                </span>
              </p>
            ) : null)}
          {isClaudeCodeRuntime && !(runtimeCards && runtimeRuleKind) ? (
            // No disabled fieldset around the cards: the boxes of someone
            // who may not change them stay focusable, so their state can be
            // read. What sets the connection up is disabled on its own.
            <div>
              <ClaudeCodeInferenceSettings
                lock={shownAccountLock}
                noWaySelected={noAccountWay}
                onLockChange={setAccountLock}
                onNoWaySelected={() => setAccountWaysCleared(true)}
                waysReadOnly={!canLockAccount}
                lockProblem={accountLockProblem}
                runtimeCommand={runtime?.command?.[0] ?? null}
                connectionPickers={companyConnectionControl}
              />
            </div>
          ) : (
            <div className="space-y-2">
              {runtime && agentRuntimeEnabled ? (
                // A runtime's accounts, as the same cards whatever it runs.
                <AgentAccountOptions
                  label="Credentials to use"
                  // Under the runtime's rule there is one kind, and nothing
                  // to say about a choice between two.
                  meaning={
                    runtimeRuleKind
                      ? undefined
                      : accountWaysMeaning(
                          {
                            subscription: subscriptionWayOpen,
                            provider: companyWayOpen,
                          },
                          companyAccountName(runtime.command?.[0]),
                        )
                  }
                  options={runtimeAccountOptions}
                  // The plans a rule leaves open are still the agent's to
                  // tick.
                  readOnly={!canLockAccount && !runtimeRuleKind}
                  problem={accountLockProblem}
                />
              ) : (
                <fieldset
                  disabled={accountLockedForViewer}
                  className="flex flex-wrap items-center gap-2"
                >
                  <div className="min-w-0">{providerKeyControl}</div>
                  {!agentModelPoolId && (
                    <div className="min-w-0">{modelControl}</div>
                  )}
                </fieldset>
              )}
            </div>
          )}
          {accountLockedForViewer && !runtimeRuleKind && (
            <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
              <Lock className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
              <span>
                This agent&apos;s account is locked. Only people who can{" "}
                {accountChangeNeeds} the{" "}
                {runtimeSettingsReadOnlyBy ?? "agent's"} runtime can change it.
              </span>
            </p>
          )}
          {accountWaysReadOnlyForViewer && (
            // The boxes do not answer a click, so the reason is said.
            <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
              <Lock className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
              <span>
                Only people who can {accountChangeNeeds} the{" "}
                {runtimeSettingsReadOnlyBy ?? "agent's"} runtime can change
                which accounts run it.
              </span>
            </p>
          )}
          {runtimeModelIncompatibility && hasCompleteLlmSelection && (
            <output
              aria-live="polite"
              className="flex items-start gap-1.5 text-xs text-muted-foreground"
            >
              <InfoIcon className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
              <span>Choose a compatible model or runtime to save.</span>
            </output>
          )}
          {showNoToolsModelNotice && (
            <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
              <InfoIcon className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
              <span>
                This model doesn&apos;t support tools, so this{" "}
                {agentTypeDisplayName[agentType] || "agent"}
                &apos;s tools won&apos;t be used in its chats. Pick a different
                model to use tools.
              </span>
            </p>
          )}
        </>
      )}
    </div>
  );

  return (
    <form
      id={formId}
      className="flex flex-col"
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        if (!submitEnabled) return;
        void handleSave();
      }}
    >
      <fieldset disabled={readOnly} className="contents">
        <div className="space-y-4">
          {showConfigurationSections && agentType === "profile" && (
            <Alert variant="warning">
              <AlertTriangle className="h-4 w-4" />
              <AlertDescription>
                This is a legacy entity that works both as MCP Gateway and LLM
                Proxy. It appears on both tables and shares Name, Team, and
                Labels.
              </AlertDescription>
            </Alert>
          )}

          {/* One panel per step, its sections divided by a rule — the same
              shape the MCP server form uses, so a step reads as one thing to
              fill in rather than a stack of unrelated cards. A mounted panel
              that is not the active one is hidden, not unmounted: the create
              wizard walks every panel on this one form. */}
          {showConfigurationSections && (
            <SettingsSectionGroup
              className={cn(!isActiveSection("configuration") && "hidden")}
            >
              {/* Section 1: what the record is and how it is prompted — the
                  four fields someone opens this page to change. It carries no
                  title of its own: the page's side nav already names this
                  section, and saying it twice reads as a mistake. */}
              {showPrimarySettingsCard && (
                <SettingsSection>
                  {!agent && runtime && agentRuntimeEnabled && (
                    <AgentRuntimeHowItWorks />
                  )}
                  {/* Name + Icon (hidden for built-in agents, shown in dialog title) */}
                  {!isBuiltIn && (
                    <IdentityFields
                      icon={icon}
                      onIconChange={setIcon}
                      fallbackType={defaultIconType}
                      showLogos={agentType === "agent"}
                      label={<Label htmlFor="agentName">Name *</Label>}
                    >
                      <Input
                        id="agentName"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder={getNamePlaceholder(agentType)}
                        autoFocus
                      />
                    </IdentityFields>
                  )}

                  {/* Description (hidden for built-in agents) */}
                  {shouldShowDescriptionField({ agentType, isBuiltIn }) && (
                    <div className="space-y-2">
                      <Label htmlFor="agentDescription">Description</Label>
                      <FieldDescription id="agent-description-hint">
                        Helps people and other agents pick it.
                      </FieldDescription>
                      <Textarea
                        aria-describedby="agent-description-hint"
                        id="agentDescription"
                        value={description}
                        onChange={(e) => setDescription(e.target.value)}
                        placeholder={getDescriptionPlaceholder(agentType)}
                        className="min-h-[60px]"
                      />
                    </div>
                  )}

                  {afterDescription}

                  {showsModelControl &&
                    (agent ||
                      !isInternalAgent ||
                      !agentRuntimeEnabled ||
                      runsOnBuiltInHarness) &&
                    modelBlock}

                  {/* Instructions: what the agent is told to do. Saved with the
                      rest of this panel, so one Save covers the whole tab. */}
                  {isInternalAgent && (
                    <div className="space-y-2">
                      <SystemPromptEditor
                        title="Instructions"
                        description={
                          runtime
                            ? "Added to every task, on top of what the person asks."
                            : "Define what this agent should do, how it should respond, and any rules it should follow."
                        }
                        value={systemPrompt}
                        onChange={setSystemPrompt}
                        readOnly={readOnly}
                        variant="default"
                        headerExtra={
                          defaultSystemPrompt !== undefined && !readOnly ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="shrink-0"
                              disabled={systemPrompt === defaultSystemPrompt}
                              onClick={() =>
                                setSystemPrompt(defaultSystemPrompt)
                              }
                            >
                              <RotateCcw className="size-4" />
                              <span>Reset to default</span>
                            </Button>
                          ) : undefined
                        }
                      />
                    </div>
                  )}

                  {!agent &&
                    isInternalAgent &&
                    agentRuntimeEnabled &&
                    canConfigureRuntime === true &&
                    !runsOnBuiltInHarness && (
                      <div className="space-y-4 border-t pt-6">
                        <AgentRuntimePicker
                          selectedId={selectedRuntimeId}
                          value={runtime}
                          onSelect={(id, nextRuntime) => {
                            setSelectedRuntimeId(id);
                            setAgentRuntime(nextRuntime);
                            catalogSubscriptionAppliedRef.current = false;
                            cancelPendingCreatedKeySelection();
                            pendingModelAutoSelectionRef.current = null;
                            lastAutoSelectedProviderRef.current = null;
                            if (
                              nextRuntime?.claudeCode?.authentication ===
                                "subscription" ||
                              (nextRuntime &&
                                selectedApiKey &&
                                !getAgentRuntimeProviderCompatibility({
                                  inferenceProtocol:
                                    nextRuntime.inferenceProtocol,
                                  runtimeCommand: nextRuntime.command,
                                  provider: selectedApiKey.provider,
                                }).compatible)
                            ) {
                              setLlmApiKeyId(null);
                              setLlmModel(null);
                            }
                          }}
                          onChange={setAgentRuntime}
                          readOnlyBy={runtimeSettingsReadOnlyBy}
                          accountsLeftToAgent={runtimeLeavesAccountToAgent}
                          runtimeFixes={runtimeFixes}
                          runtimeSelectedFromCatalog={
                            runtimeSelectedFromCatalog
                          }
                          modelBlock={showsModelControl ? modelBlock : null}
                          modelSummary={modelSummary}
                          modelAttention={modelAttention}
                        />
                      </div>
                    )}
                </SettingsSection>
              )}
            </SettingsSectionGroup>
          )}

          {/* Who can use it, at the foot of General as on the detail page:
              outside the group, so no rule separates it from the fields. It
              takes back the group's bottom padding to sit at field spacing. */}
          {showConfigurationSections && !agent && agentType !== "llm_proxy" && (
            <div
              className={cn(
                "-mt-6",
                !isActiveSection("configuration") && "hidden",
              )}
            >
              <InitialResourcePermissions
                standalone
                resource={agentType === "mcp_gateway" ? "mcpGateway" : "agent"}
                grants={initialGrants}
                onChange={setInitialGrants}
              />
            </div>
          )}

          {/* Messaging channels: a surface of its own, because the
              assignments save through their own endpoint rather than with the
              agent record's fields. */}
          {showMessagingSection &&
            agentType === "agent" &&
            !isBuiltIn &&
            canReadAgentTriggers && (
              <SettingsSectionGroup
                className={cn(!isActiveSection("messaging") && "hidden")}
              >
                <SettingsSection>
                  <AgentChannelHowItWorks
                    hasRuntime={!!runtime && agentRuntimeEnabled}
                  />
                </SettingsSection>
                {/* The editor renders its own Channels and Email sections:
                    the two are different kinds of thing, and neither belongs
                    inside the other's list. */}
                <AgentChatAppsEditor
                  // Before the record exists the channels are picked against
                  // the draft on this form, and written once Create has given
                  // it an id.
                  subject={
                    agent ?? {
                      id: null,
                      name: name.trim() || "This agent",
                      icon: icon || null,
                      // The draft's reach comes from the grants picked on
                      // General, as it will once the record exists.
                      scope: grantsAudience(initialGrants),
                      authorId: currentUserId,
                    }
                  }
                  emailAgent={agent ?? null}
                  // See `confirmTransfers`: on create the write happens after
                  // the record exists, so a cancel there would mean deleting it.
                  confirmTransfers={!!agent}
                  readOnly={readOnly}
                  onDirtyChange={setChannelAssignmentsDirty}
                  standaloneSave={false}
                  onSaveHandlerChange={registerChannelAssignmentsSave}
                />
                <SettingsSection
                  title="Other ways to start tasks"
                  description="Nothing to set up here. These work as soon as the agent exists."
                >
                  <AgentOtherTaskSources
                    hasRuntime={!!runtime && agentRuntimeEnabled}
                  />
                </SettingsSection>
              </SettingsSectionGroup>
            )}

          {showToolsSections && toolsPanelHasContent && (
            <SettingsSectionGroup
              className={cn(!isActiveSection("tools") && "hidden")}
            >
              {runtime && agentRuntimeEnabled && (
                <SettingsSection>
                  <AgentRuntimeToolSources />
                </SettingsSection>
              )}
              {/* Section 3: Tools and optional knowledge sources */}
              {showTools && (
                <SettingsSection
                  title={isBuiltIn ? "Tools" : "Tools & Knowledge"}
                  description={
                    isBuiltIn
                      ? "Tools this agent can call while it works."
                      : "What this agent can call while it works, and what it can search before answering."
                  }
                  data-testid={E2eTestId.AgentToolsSection}
                >
                  <div className="space-y-3">
                    {/* Each card states what the list below it means: in All
                        it blocks tools, in Manual it allows them. Both panels
                        stay mounted, so the counts are resolved here rather
                        than inside either of them. */}
                    <AccessModeCards
                      label="Tool access"
                      mode={autoToolsMode ? "all" : "manual"}
                      readOnly={isBuiltIn}
                      onModeChange={(mode) => {
                        const auto = mode === "all";
                        setAccessAllTools(auto);
                        // Dynamic access only works through the search/run
                        // dispatch surface, so picking it enables that mode.
                        if (auto) setToolExposureMode("search_and_run_only");
                      }}
                      all={{
                        title: "All tools",
                        rule: "Everything is on, including tools added later. Disable the ones you don't want.",
                        stat: accessModeCountStat(
                          exclusionsState
                            ? exclusionsState.current.excludedToolIds.length
                            : null,
                          "disabled",
                        ),
                      }}
                      manual={{
                        title: "Manual",
                        rule: "Only the tools you pick. New tools stay off.",
                        stat: accessModeCountStat(
                          assignedToolCount,
                          "assigned",
                        ),
                      }}
                      footnote={
                        autoToolsMode ? (
                          <p>
                            To save context, the{" "}
                            {agentType === "mcp_gateway" ? "gateway" : "agent"}{" "}
                            sees only{" "}
                            <code className="font-mono">search_tools</code> and{" "}
                            <code className="font-mono">run_tool</code>, and
                            looks up the rest when it needs one.
                          </p>
                        ) : null
                      }
                    />
                    {/* Auto and Custom are the same pair of fields inversed —
                        every tool and source minus a set, or exactly a set — so
                        they carry the same order, the same widgets and the same
                        counts, and differ only in what being listed means. Each
                        stays mounted while the other shows, so pending edits and
                        the save-time refs survive a tab flip. */}
                    <div
                      className={cn(
                        "space-y-3 pt-1",
                        !autoToolsMode && "hidden",
                      )}
                    >
                      <div
                        className="space-y-2"
                        data-testid={E2eTestId.AgentToolExclusions}
                      >
                        <AgentToolExclusionsEditor
                          ref={agentToolExclusionsEditorRef}
                          agentId={agent?.id}
                          isPersonalGateway={agent?.isPersonalGateway}
                          active={autoToolsMode}
                          seedDefaultExclusions={seedDefaultExclusions}
                          pendingAssignedToolIds={pendingSelectedToolIds}
                          onStateChange={setExclusionsState}
                        />
                      </div>
                      {canReadKnowledgeBase && (
                        <div className="space-y-2">
                          {/* The count and the hint describe assigning, which
                              is not on offer until knowledge is set up. The
                              empty state is the whole answer there. */}
                          {isKnowledgeConfigured && (
                            <p className="text-sm text-muted-foreground">
                              {excludedSourcesSummary(
                                disabledKnowledgeSourceIds.length,
                              )}
                            </p>
                          )}
                          {isKnowledgeConfigured ? (
                            <KnowledgeSourcesEditor
                              readOnly={readOnly}
                              sources={environmentConnectors.map(
                                (connector) => ({
                                  id: connector.id,
                                  name: connector.name,
                                  description:
                                    connector.description ||
                                    connector.connectorType,
                                  connectorType: connector.connectorType,
                                }),
                              )}
                              selectedIds={disabledKnowledgeSourceIds}
                              onToggle={toggleDisabledKnowledgeSource}
                              tone="exclude"
                              label="Disable sources"
                              createAction={KNOWLEDGE_CONNECTOR_CREATE_ACTION}
                              testIds={{
                                container:
                                  E2eTestId.AgentKnowledgeSourceExclusions,
                                pill: E2eTestId.AgentKnowledgeSourceExclusionPill,
                                combobox:
                                  E2eTestId.AgentKnowledgeSourceExclusionsCombobox,
                              }}
                            />
                          ) : (
                            knowledgeNotConfiguredNotice
                          )}
                        </div>
                      )}
                    </div>
                    <div
                      className={cn(
                        "space-y-3 pt-1",
                        autoToolsMode && "hidden",
                      )}
                    >
                      <div
                        className="space-y-2"
                        data-testid={E2eTestId.AgentToolAssignments}
                      >
                        {/* The environment scope moved into the server
                            picker, where the list it describes actually is —
                            here it sat over the pills a pick produces, which
                            it says nothing about. */}
                        {!agent && selectedToolsCount > 0 && (
                          <p className="text-xs text-muted-foreground">
                            Some recommended {appName} MCP tools are
                            pre-selected for you.
                          </p>
                        )}
                        <AgentToolsEditor
                          readOnly={readOnly}
                          ref={agentToolsEditorRef}
                          agentId={agent?.id}
                          assignmentScope={scope}
                          assignmentTeamIds={assignedTeamIds}
                          onSelectedCountChange={setSelectedToolsCount}
                          onSelectedToolIdsChange={setPendingSelectedToolIds}
                          onPendingChangesChange={setHasPendingToolChanges}
                          environmentScopingEnabled={environmentScopingEnabled}
                          agentEnvironmentId={environmentId ?? null}
                          agentEnvironmentName={agentEnvironmentName}
                          onConflictsChange={setMcpEnvConflicts}
                          openComboboxOnMount={openToolsCombobox}
                          includeAppCatalogs={shouldOfferAppCatalogs(agentType)}
                        />
                      </div>
                      {canReadKnowledgeBase && !isBuiltIn && (
                        <div className="space-y-2">
                          {/* At zero the editor's own empty state names the
                              count and the tool assigning one produces, so
                              neither is repeated above it. */}
                          {isKnowledgeConfigured &&
                            assignedKnowledgeSourceIds.length > 0 && (
                              <>
                                <p className="text-sm text-muted-foreground">
                                  Knowledge sources (
                                  {assignedKnowledgeSourceIds.length})
                                </p>
                                <p className="text-xs text-muted-foreground">
                                  Assigning a source gives this{" "}
                                  {agentType === "mcp_gateway"
                                    ? "gateway"
                                    : "agent"}{" "}
                                  a <code>query_knowledge_sources</code> tool to
                                  search it.
                                </p>
                              </>
                            )}
                          {isKnowledgeConfigured ? (
                            <KnowledgeSourcesEditor
                              readOnly={readOnly}
                              sources={assignableKnowledgeSources}
                              selectedIds={assignedKnowledgeSourceIds}
                              onToggle={toggleAssignedKnowledgeSource}
                              tone="assign"
                              label="Add"
                              createAction={KNOWLEDGE_CONNECTOR_CREATE_ACTION}
                              testIds={{
                                container: E2eTestId.AgentKnowledgeSources,
                                pill: E2eTestId.AgentKnowledgeSourcePill,
                                combobox:
                                  E2eTestId.AgentKnowledgeSourcesCombobox,
                              }}
                            />
                          ) : (
                            knowledgeNotConfiguredNotice
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* How the tools above reach the model. They were briefly a
                      section of their own, which gave two switches a heading
                      and a description of their own and made the tab longer
                      without making it clearer — and named that section
                      "Loading" when only one of the two is about loading. They
                      belong under the tools they qualify, ruled off so they do
                      not read as a footnote to the pill row. */}
                  {/* Hidden in Auto alone, where the backend pins both —
                      progressive loading on, missing connections to asking
                      when a tool needs one — and the mode's summary says so,
                      which beats two locked controls.

                      Not hidden merely because nothing is assigned yet: these
                      are stored per record, so someone may set one before
                      adding a tool, and a saved value with no way to reach it
                      is worse than a row with nothing yet to act on. */}
                  <div
                    className={cn(
                      // No `divide-y`: the row below draws its own rule,
                      // inset past the icon column, and the two together
                      // stacked one line on another.
                      "mt-2 border-t pt-2",
                      (autoToolsMode || isBuiltIn) && "hidden",
                    )}
                    data-testid={E2eTestId.AgentToolLoadingSection}
                  >
                    <AgentToolBehaviorSettings
                      progressiveToolLoading={progressiveToolLoading}
                      onProgressiveToolLoadingChange={(progressive) =>
                        setToolExposureMode(
                          progressive ? "search_and_run_only" : "full",
                        )
                      }
                      missingCredentialBehavior={
                        effectiveMissingCredentialBehavior
                      }
                      onMissingCredentialBehaviorChange={
                        setMissingCredentialBehavior
                      }
                      locked={autoToolsMode}
                      toolExposureDocsUrl={toolExposureDocsUrl}
                      toolConnectionsDocsUrl={toolConnectionsDocsUrl}
                    />
                  </div>
                </SettingsSection>
              )}

              {showActivationSkills && (
                <SettingsSection
                  title="Skills"
                  description={
                    readOnly
                      ? "Skills available to you through this agent. Visibility shows how each skill is shared."
                      : "Choose which available skills this agent may load. Skill access for each person is still enforced."
                  }
                >
                  {readOnly ? (
                    <AgentActivationSkillsTable
                      key={`${agent?.id ?? "draft"}:${environmentId ?? "default"}`}
                      agentId={agent?.id}
                      environmentId={environmentId}
                    />
                  ) : (
                    <AgentActivationSkillsEditor
                      ref={agentActivationSkillsEditorRef}
                      agentId={agent?.id}
                      environmentId={environmentId}
                      onDirtyChange={setActivationSkillsDirty}
                      onReadyChange={setActivationSkillsReady}
                    />
                  )}
                </SettingsSection>
              )}

              {/* Section 4: Subagents */}
              {showSubagents && (
                <SettingsSection
                  // A gateway's are agents its clients call, not agents
                  // under another one.
                  title={isInternalAgent ? "Subagents" : "Agents"}
                  // An agent hands the task over itself. A gateway does not
                  // run anything — it advertises each agent as a delegation
                  // tool and its client decides when to call one — so saying it
                  // "hands a task over" would describe the wrong actor.
                  description={
                    isInternalAgent
                      ? "Agents this one may delegate work to, locally or over A2A."
                      : agentType === "mcp_gateway"
                        ? "Clients connected to this MCP gateway can call the agents assigned here as tools. Assign an Agent Runtime agent here so a coding agent on a laptop can hand work over to it."
                        : `Agents this ${agentTypeDisplayName[agentType] || "agent"} offers its clients as delegation tools.`
                  }
                >
                  {!subagentSetsLoaded ? (
                    <p className="text-sm text-muted-foreground">
                      <span>
                        {isInternalAgent
                          ? "Loading subagents…"
                          : "Loading agents…"}
                      </span>
                    </p>
                  ) : (
                    <div className="space-y-3">
                      <AccessModeCards
                        label={
                          isInternalAgent ? "Subagent access" : "Agent access"
                        }
                        mode={accessAllSubagents ? "all" : "manual"}
                        onModeChange={(mode) => {
                          const nextAll = mode === "all";
                          setAccessAllSubagents(nextAll);
                          if (nextAll) {
                            setSubagentLoadBalancing((prev) =>
                              resolveEffectiveSubagentLoadBalancingConfig(
                                prev,
                                true,
                              ),
                            );
                          }
                        }}
                        all={{
                          title: "All agents",
                          rule: "Every local agent, including ones added later. Exclude the ones you don't want.",
                          stat: accessModeCountStat(
                            disabledSubagentCount,
                            "excluded",
                          ),
                        }}
                        manual={{
                          title: "Manual",
                          rule: "Only the agents you pick. New agents stay off.",
                          stat: accessModeCountStat(
                            delegationTargetCount,
                            "assigned",
                          ),
                        }}
                        footnote={
                          accessAllSubagents ? (
                            <p>
                              <span>
                                {`To save context, the ${isInternalAgent ? "subagents" : "agents"} are not listed as tools: the ${agentType === "mcp_gateway" ? "gateway's client" : "agent"} looks one up with `}
                              </span>
                              <code className="font-mono">search_tools</code>
                              <span> and runs it with </span>
                              <code className="font-mono">run_tool</code>
                              <span>.</span>
                            </p>
                          ) : null
                        }
                      />
                      {/* Only a choice for Manual: All agents is always loaded
                          progressively, which its own footnote says. It sits
                          right under the mode it belongs to, above the list. */}
                      {!accessAllSubagents && (
                        <div className="border-b pb-4">
                          <AgentSubagentLoadingSetting
                            progressive={progressiveSubagentLoading}
                            onProgressiveChange={setProgressiveSubagentLoading}
                            readOnly={readOnly}
                            noun={isInternalAgent ? "subagent" : "agent"}
                          />
                        </div>
                      )}
                      <SubagentsEditor
                        agentId={agent?.id}
                        readOnly={readOnly}
                        localMode={accessAllSubagents ? "all" : "selected"}
                        canReadAgents={canReadAgents === true}
                        selectedAgentIds={selectedDelegationTargetIds}
                        onSelectionChange={setSelectedDelegationTargetIds}
                        disabledAgentIds={disabledSubagentIds}
                        onDisabledSelectionChange={setDisabledSubagentIds}
                        emptyDescription={
                          isInternalAgent
                            ? undefined
                            : "No delegation tools appear in this gateway's tool list."
                        }
                        noun={isInternalAgent ? "subagent" : "agent"}
                        weightedMode={
                          supportsSubagents &&
                          subagentLoadBalancing?.enabled === true &&
                          subagentLoadBalancing.algorithm === "weighted"
                        }
                        weights={subagentLoadBalancing?.weights}
                        onWeightChange={handleSubagentWeightChange}
                      />
                      {supportsSubagents && (
                        <SubagentLoadBalancingSection
                          value={subagentLoadBalancing}
                          onChange={setSubagentLoadBalancing}
                          selectedAgentIds={selectedDelegationTargetIds}
                          readOnly={readOnly}
                          isGateway={agentType === "mcp_gateway"}
                          isAllSubagentsMode={accessAllSubagents}
                        />
                      )}
                      <OutboundAgentsEditor
                        agentId={agent?.id}
                        readOnly={readOnly}
                        availableA2aAgents={a2aRemoteAgents.data ?? []}
                        currentA2aDelegations={currentA2aDelegations}
                        selectedConnectionIds={selectedA2aConnectionIds}
                        onSelectionChange={setSelectedA2aConnectionIds}
                        assignmentsLoaded={a2aDelegationsLoaded}
                        assignmentsError={a2aDelegationsError}
                        agentsPending={a2aRemoteAgents.isPending}
                        agentsError={!!a2aRemoteAgents.isError}
                      />
                    </div>
                  )}
                </SettingsSection>
              )}

              {/* Hooks (internal agents only; shown when the agent runtime is
                  available, since hooks run in its sandbox). Hooks staged on
                  a record that does not exist yet are written right after the
                  create. */}
              {showsHooks && (
                <SettingsSection
                  title={
                    <span className="flex items-center gap-2">
                      <span>Hooks</span>
                      <BetaBadge />
                    </span>
                  }
                  description={
                    <>
                      Scripts this agent runs in its sandbox when a lifecycle
                      event fires.{" "}
                      <ExternalDocsLink
                        href={getDocsUrl(DocsPage.PlatformAgentHooks)}
                        className="underline"
                        showIcon={false}
                      >
                        Learn more
                      </ExternalDocsLink>
                    </>
                  }
                >
                  <AgentHooksEditor
                    ref={agentHooksEditorRef}
                    agentId={agent?.id}
                  />
                </SettingsSection>
              )}
            </SettingsSectionGroup>
          )}

          {agent &&
            showRuntimeSection &&
            agentType === "agent" &&
            runtimeEditable &&
            !isBuiltIn && (
              <div
                className={cn(
                  "space-y-6",
                  !isActiveSection("runtime") && "hidden",
                )}
              >
                {canConfigureRuntime === false && (
                  <InlineNotice variant="info">
                    <InfoIcon />
                    <span className="font-medium">
                      Runtime settings are read-only
                    </span>
                    <InlineNoticeText>
                      You don't have permission to use this agent's runtime.
                      Existing settings are preserved.
                    </InlineNoticeText>
                  </InlineNotice>
                )}
                {canConfigureRuntime && runtimeSettingsReadOnlyBy && (
                  <RuntimeSettingsNotice
                    name={runtimeSettingsReadOnlyBy}
                    accountsLeftToAgent={runtimeLeavesAccountToAgent}
                    fixes={runtimeFixes}
                  />
                )}
                <fieldset disabled={canConfigureRuntime !== true}>
                  <AgentRuntimeFields
                    value={runtime}
                    // A saved agent with a dedicated runtime keeps it: one
                    // without would be another kind of agent under its name.
                    onChange={(next) => {
                      if (next === null && agent?.runtime) return;
                      setAgentRuntime(next);
                    }}
                    locked={!!runtimeSettingsReadOnlyBy}
                    keepsRuntime={!!agent?.runtime}
                  />
                  {runtime && (
                    <AgentRuntimeOptionsFields
                      // A panel left open belongs to the agent it was opened on.
                      key={agent?.id ?? "new"}
                      value={runtimeOptions}
                      onChange={setRuntimeOptions}
                      defaultRuntime={runtime}
                    />
                  )}
                </fieldset>
              </div>
            )}

          {/* The Advanced step: security, passthrough
              headers, the identity provider, and labels. A built-in agent has
              none. */}
          {showAdvancedSections && !isBuiltIn && (
            <SettingsSectionGroup
              className={cn(!isActiveSection("advanced") && "hidden")}
            >
              {!agent && (
                <SettingsSection>
                  <p className="rounded-lg bg-muted px-4 py-3 text-sm text-muted-foreground">
                    Optional. The defaults work in most cases.
                  </p>
                </SettingsSection>
              )}
              {/* Suggested Prompts (Agent only, not built-in, collapsible) */}
              {isInternalAgent && !isBuiltIn && (
                <SettingsSection
                  title="Suggested prompts"
                  description={`Shown to users when starting a new chat. Max ${MAX_SUGGESTED_PROMPTS} prompts, title max ${MAX_SUGGESTED_PROMPT_TITLE_LENGTH} chars, prompt max ${MAX_SUGGESTED_PROMPT_TEXT_LENGTH} chars.`}
                >
                  <Collapsible
                    open={suggestedPromptsOpen}
                    onOpenChange={setSuggestedPromptsOpen}
                    className="group"
                  >
                    <div className="overflow-hidden rounded-md border">
                      {suggestedPrompts.length > 0 ? (
                        <CollapsibleTrigger className="flex w-full items-center justify-between gap-3 p-3 transition-colors [&:hover:not(:has(button:hover))]:bg-muted/50 [&[data-state=open]>div>svg]:rotate-90">
                          <span className="text-sm font-medium">
                            {suggestedPrompts.length} prompt
                            {suggestedPrompts.length === 1 ? null : (
                              <span>s</span>
                            )}
                          </span>
                          <div className="flex items-center gap-2 shrink-0">
                            {suggestedPromptsOpen && (
                              <TooltipProvider>
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <span>
                                      <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        disabled={
                                          suggestedPrompts.length >=
                                          MAX_SUGGESTED_PROMPTS
                                        }
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setSuggestedPrompts((prev) => [
                                            ...prev,
                                            { summaryTitle: "", prompt: "" },
                                          ]);
                                        }}
                                      >
                                        <Plus className="h-4 w-4 mr-1" />
                                        Add
                                      </Button>
                                    </span>
                                  </TooltipTrigger>
                                  {suggestedPrompts.length >=
                                    MAX_SUGGESTED_PROMPTS && (
                                    <TooltipContent>
                                      Maximum of {MAX_SUGGESTED_PROMPTS}{" "}
                                      suggested prompts reached
                                    </TooltipContent>
                                  )}
                                </Tooltip>
                              </TooltipProvider>
                            )}
                            <ChevronRight className="h-4 w-4 text-muted-foreground transition-transform" />
                          </div>
                        </CollapsibleTrigger>
                      ) : (
                        <div className="flex items-center justify-between gap-3 p-3">
                          <span className="text-sm text-muted-foreground">
                            None yet
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            className="self-start"
                            size="sm"
                            onClick={() => {
                              setSuggestedPrompts([
                                { summaryTitle: "", prompt: "" },
                              ]);
                              setSuggestedPromptsOpen(true);
                            }}
                          >
                            <Plus className="h-4 w-4 mr-1" />
                            Add
                          </Button>
                        </div>
                      )}
                      <CollapsibleContent>
                        <div className="border-t p-3 space-y-4">
                          {suggestedPrompts.map((sp, index) => (
                            <div
                              // oxlint-disable-next-line react/no-array-index-key -- items have no stable ID
                              key={`sp-${index}`}
                              className="space-y-2 rounded-md border p-3 relative"
                            >
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                className="absolute top-2 right-2"
                                aria-label="Remove suggested prompt"
                                onClick={() => {
                                  setSuggestedPrompts((prev) => {
                                    const next = prev.filter(
                                      (_, i) => i !== index,
                                    );
                                    if (next.length === 0)
                                      setSuggestedPromptsOpen(false);
                                    return next;
                                  });
                                }}
                              >
                                <X className="h-3 w-3" />
                              </Button>
                              <div className="space-y-1 pr-8">
                                <Label className="text-xs">Button Label</Label>
                                <Input
                                  value={sp.summaryTitle}
                                  onChange={(e) =>
                                    setSuggestedPrompts((prev) =>
                                      prev.map((p, i) =>
                                        i === index
                                          ? {
                                              ...p,
                                              summaryTitle: e.target.value,
                                            }
                                          : p,
                                      ),
                                    )
                                  }
                                  placeholder="e.g. Summarize recent changes"
                                  maxLength={MAX_SUGGESTED_PROMPT_TITLE_LENGTH}
                                  aria-label="Button Label"
                                />
                              </div>
                              <div className="space-y-1">
                                <Label className="text-xs">Prompt</Label>
                                <Textarea
                                  value={sp.prompt}
                                  onChange={(e) =>
                                    setSuggestedPrompts((prev) =>
                                      prev.map((p, i) =>
                                        i === index
                                          ? { ...p, prompt: e.target.value }
                                          : p,
                                      ),
                                    )
                                  }
                                  placeholder="The full prompt sent when clicked"
                                  className="min-h-[60px]"
                                  maxLength={MAX_SUGGESTED_PROMPT_TEXT_LENGTH}
                                  aria-label="Suggested prompt"
                                />
                              </div>
                            </div>
                          ))}
                        </div>
                      </CollapsibleContent>
                    </div>
                  </Collapsible>
                </SettingsSection>
              )}

              {/* Skills served over MCP (SEP-2640). Gateways only, behind the
                  draft-extension feature flag. It sits in Advanced rather than
                  beside Tools & Knowledge: these are resources the gateway
                  serves out to clients, not things it calls for itself. */}
              {showSkills && (
                <SettingsSection
                  title="Skills over MCP"
                  description={
                    <>
                      Skills this {agentTypeDisplayName[agentType] || "agent"}{" "}
                      serves to MCP clients as <code>skill://</code> resources,
                      alongside the client&apos;s own.
                    </>
                  }
                >
                  {/* Nothing editable until the reads behind it succeed. The
                      controls below are seeded from those reads and saved back
                      as a full replace, so rendering their defaults early would
                      show a gateway publishing everything as publishing
                      nothing — and let an admin save that reading. */}
                  {skillsFailed ? (
                    <p className="text-sm text-destructive">
                      <span>
                        Could not load the published skills for this{" "}
                        {agentTypeDisplayName[agentType] || "agent"}. Close and
                        reopen to try again — the published set stays as it is,
                        and your other changes still save.
                      </span>
                    </p>
                  ) : !skillsLoaded ? (
                    <p className="text-sm text-muted-foreground">
                      <span>Loading published skills…</span>
                    </p>
                  ) : (
                    <SkillAccessModeEditor
                      mode={accessAllSkills ? "all" : "manual"}
                      onModeChange={(mode) =>
                        setAccessAllSkills(mode === "all")
                      }
                      allRule="Every organization-wide skill in this environment, including new ones. Exclude the ones you don't want."
                      allStat={accessModeCountStat(
                        excludedSkillIds.length,
                        "excluded",
                      )}
                      manualStat={accessModeCountStat(
                        assignedSkillIds.length,
                        "assigned",
                      )}
                      availableSkillsView={
                        <AvailableSkillsDialog
                          source={{
                            kind: "gateway",
                            skills: availableSkillsForExclusion,
                            excludedIds: excludedSkillIds,
                          }}
                        />
                      }
                      allEditor={
                        <div className="space-y-2">
                          <p className="pt-1 text-xs text-muted-foreground">
                            Other skills need permission to share them and a
                            manual assignment.
                          </p>
                          <div className="space-y-1.5">
                            <AgentSkillsEditor
                              availableSkills={availableSkillsForExclusion}
                              selectedSkillIds={excludedSkillIds}
                              onSelectionChange={setExcludedSkillIds}
                              gateway={skillGateway}
                              currentUserId={currentUserId}
                              tone="exclude"
                              onSearchChange={setSkillSearch}
                              isSearching={skillSearchPending}
                              placeholder="Search skills to exclude..."
                            />
                          </div>
                        </div>
                      }
                      manualEditor={
                        <div className="space-y-1.5">
                          <p className="pt-1 text-xs text-muted-foreground">
                            Only the skills you assign below are published.
                            Templated and agent-delegated skills cannot be
                            published, a personal skill only by its own author,
                            and a skill restricted to other environments not at
                            all.
                          </p>
                          <AgentSkillsEditor
                            availableSkills={availableSkills}
                            selectedSkillIds={assignedSkillIds}
                            onSelectionChange={setAssignedSkillIds}
                            gateway={skillGateway}
                            currentUserId={currentUserId}
                            onSearchChange={setSkillSearch}
                            isSearching={skillSearchPending}
                          />
                        </div>
                      }
                    />
                  )}
                  {!skillsFailed && skillsLoaded && (
                    <div className="space-y-1.5 pt-4">
                      <h4 className="text-sm font-medium">
                        From connected MCP servers
                      </h4>
                      <p className="text-xs text-muted-foreground">
                        Skills your MCP servers publish, served with their
                        connection&apos;s credentials. Pick each one; All mode
                        never includes them. You can publish skills only from
                        connections you manage.
                      </p>
                      <GatewayMcpSkillsEditor
                        selectedKeys={mcpSkillKeys}
                        onSelectionChange={setMcpSkillKeys}
                        storedSkills={currentSkillAssignments?.mcpSkills ?? []}
                        environmentId={environmentId ?? null}
                      />
                    </div>
                  )}
                </SettingsSection>
              )}

              {/* Custom Header Passthrough (MCP Gateway only) */}
              {agentType === "mcp_gateway" && (
                <SettingsSection
                  title="Header passthrough"
                  description="Request headers forwarded verbatim to the MCP servers behind this gateway."
                >
                  <div className="space-y-2">
                    <Label>Custom Header Passthrough</Label>
                    <FieldDescription>
                      Client request headers to pass through to downstream MCP
                      servers. Case-insensitive.
                    </FieldDescription>
                    <div className="flex flex-wrap gap-1.5">
                      {passthroughHeaders.map((header) => (
                        <Badge
                          key={header}
                          variant="secondary"
                          className="gap-1 pr-1"
                        >
                          {header}
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-4 w-4 p-0 hover:bg-transparent"
                            aria-label="Remove header"
                            onClick={() =>
                              setPassthroughHeaders((prev) =>
                                prev.filter((h) => h !== header),
                              )
                            }
                          >
                            <X className="h-3 w-3" />
                          </Button>
                        </Badge>
                      ))}
                    </div>
                    {passthroughHeaders.length < MAX_PASSTHROUGH_HEADERS && (
                      <Input
                        placeholder="Type header name and press Enter"
                        aria-label="Add passthrough header"
                        onKeyDown={(e) => {
                          if (e.key !== "Enter") return;
                          e.preventDefault();
                          const value = e.currentTarget.value
                            .trim()
                            .toLowerCase();
                          if (!value) return;
                          if (!HEADER_NAME_REGEX.test(value)) {
                            toast.error(HEADER_NAME_VALIDATION_MESSAGE);
                            return;
                          }
                          if (BLOCKED_PASSTHROUGH_HEADERS.has(value)) {
                            toast.error(
                              `"${value}" is a hop-by-hop or protocol-level header and cannot be forwarded`,
                            );
                            return;
                          }
                          if (passthroughHeaders.includes(value)) {
                            toast.error(`"${value}" is already in the list`);
                            return;
                          }
                          setPassthroughHeaders((prev) => [...prev, value]);
                          e.currentTarget.value = "";
                        }}
                      />
                    )}
                  </div>
                </SettingsSection>
              )}

              {showGitHubActionsAccess && (
                <GitHubActionsAccessSection
                  value={githubActionsAccess}
                  onChange={setGithubActionsAccess}
                />
              )}

              {/* Identity: the issuer incoming requests may authenticate
                  with, and the identities outgoing tool calls act through. */}
              {supportsIdentityProvider &&
                (identityProviders.length > 0 || showAgentIdentities) && (
                  <SettingsSection
                    title={
                      showAgentIdentities ? "Identity" : "Identity provider"
                    }
                    description={
                      showAgentIdentities
                        ? `Who may call this ${agentTypeDisplayName[agentType] || "agent"}, and the identities its tools act through.`
                        : "The issuer whose JWTs incoming requests may authenticate with."
                    }
                    contentClassName="space-y-6"
                  >
                    {identityProviders.length > 0 && (
                      <div className="space-y-2">
                        <Label>
                          {agentType === "agent"
                            ? "Identity Provider (JWKS)"
                            : "Identity Provider (Enterprise/JWKS)"}
                        </Label>
                        <FieldDescription>
                          {agentType === "agent"
                            ? `Select the OIDC identity provider this agent should trust for direct JWKS JWT authentication over A2A (Webhook). Tools that exchange the user's token use it too, unless their MCP server names another. Leave this unset to keep authenticating A2A requests with ${appName} platform tokens.`
                            : `Select the OIDC identity provider this MCP Gateway should trust for ID-JAG and direct JWKS JWT authentication. The same provider is also used when ${appName} needs to resolve enterprise-managed downstream credentials for tool calls. Leave this unset to keep using the other supported MCP Gateway authentication methods without IdP JWT validation.`}
                          {mcpAuthDocsUrl ? (
                            <>
                              {" "}
                              <ExternalDocsLink
                                href={mcpAuthDocsUrl}
                                className="underline"
                                showIcon={false}
                              >
                                Learn more
                              </ExternalDocsLink>
                            </>
                          ) : null}
                        </FieldDescription>
                        <IdentityProviderSelect
                          identityProviders={identityProviders}
                          value={identityProviderId ?? null}
                          onChange={setIdentityProviderId}
                          noneLabel="No identity provider"
                        />
                      </div>
                    )}
                    {showAgentIdentities && (
                      <AgentIdentityBindingsField
                        agentId={persistedAgent?.id ?? null}
                        identityProviders={identityProviders}
                        selectedIdentityProviderId={identityProviderId}
                        value={identityBindings}
                        onChange={setIdentityBindingDrafts}
                      />
                    )}
                  </SettingsSection>
                )}

              {(showsEnvironmentSelector || isInternalAgent) && (
                <SettingsSection
                  title="Environment"
                  description={environmentHelpText}
                  contentClassName="space-y-6"
                >
                  {showsEnvironmentSelector && (
                    <EnvironmentSelector
                      value={environmentId ?? null}
                      onChange={setEnvironmentId}
                      resource={getResourceForAgentType(agentType)}
                      showLabel={isInternalAgent}
                    />
                  )}
                  {isInternalAgent && (
                    <AgentNetworkPolicyField
                      value={networkPolicy}
                      onChange={setNetworkPolicy}
                      disabled={!!readOnly}
                      label="Network egress"
                      description="Outbound network access for this agent's runtime and sandbox. Inherits its environment's policy unless the agent sets its own."
                    />
                  )}
                  {isInternalAgent && (
                    <AgentRuntimeNodePoolField
                      namespace={runtimeNamespace}
                      nodePool={runtimeNodePool}
                      onNamespaceChange={setRuntimeNamespace}
                      onNodePoolChange={setRuntimeNodePool}
                      disabled={!!readOnly}
                    />
                  )}
                </SettingsSection>
              )}

              {/* Labels classify the finished configuration, so they stay at
                    the end of the panel. */}
              <SettingsSection
                title="Labels"
                description="Use key-value labels to organize and filter this resource."
              >
                <ProfileLabels
                  ref={agentLabelsRef}
                  labels={labels}
                  onLabelsChange={setLabels}
                  showLabel={false}
                  showDescription={false}
                />
              </SettingsSection>
            </SettingsSectionGroup>
          )}
        </div>
      </fieldset>
      {/* Environment warnings appear above the form, below the page tabs. */}
      <PageHeaderBanner>
        {!readOnly && environmentConflicts.conflicts.length > 0 && (
          <InlineNotice
            floating
            action={
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="bg-background/80"
                disabled={environmentConflicts.isRemoving || isSaving}
                onClick={() => void handleRemoveEnvironmentConflicts()}
              >
                <span>{removeConflictingToolsLabel}</span>
              </Button>
            }
          >
            <AlertTriangle />
            <span className="font-medium">
              {environmentConflicts.conflicts.length} MCP server
              {environmentConflicts.conflicts.length === 1 ? null : (
                <span>s</span>
              )}{" "}
              not in this environment
            </span>
            <InlineNoticeText>
              Tools from{" "}
              <McpConflictServerList
                names={environmentConflicts.conflicts.map((c) => c.name)}
              />{" "}
              stop working once it moves.
            </InlineNoticeText>
          </InlineNotice>
        )}
        {!readOnly &&
          environmentConflicts.blocksSave &&
          environmentConflicts.conflicts.length === 0 && (
            <InlineNotice floating>
              <AlertTriangle />
              <InlineNoticeText>
                {environmentConflicts.isVerifying
                  ? "Checking which of this agent's tools work in the new environment…"
                  : "Could not check which of this agent's tools work in the new environment, so the change cannot be saved yet."}
              </InlineNoticeText>
            </InlineNotice>
          )}
        {!readOnly && mcpEnvConflicts.length > 0 && (
          <InlineNotice
            floating
            action={
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="bg-background/80"
                onClick={() =>
                  agentToolsEditorRef.current?.removeIncompatibleTools()
                }
              >
                Remove incompatible
              </Button>
            }
          >
            <AlertTriangle />
            <span className="font-medium">
              {mcpEnvConflicts.length} MCP server
              {mcpEnvConflicts.length === 1 ? null : <span>s</span>} not in this
              environment
            </span>
            <InlineNoticeText>
              Remove {mcpEnvConflicts.length === 1 ? "it" : "them"} or change
              the environment before saving:{" "}
              <McpConflictServerList
                names={mcpEnvConflicts.map((c) => c.name)}
              />
            </InlineNoticeText>
          </InlineNotice>
        )}
      </PageHeaderBanner>
      {!readOnly &&
        runtimeModelIncompatibility &&
        (!showConfigurationSections || !isActiveSection("configuration")) && (
          <output
            aria-live="polite"
            className="mt-4 flex items-start gap-1.5 text-xs text-muted-foreground"
          >
            <InfoIcon className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
            <span>Choose a compatible model or runtime to save.</span>
          </output>
        )}
      {footer(footerState)}
    </form>
  );
}

type AgentFormFields = {
  initialGrants: InitialPermissionGrant[];
  name: string;
  icon: string | null;
  description: string;
  systemPrompt: string;
  suggestedPrompts: Array<{ summaryTitle: string; prompt: string }>;
  assignedTeamIds: string[];
  assignedUserIds: string[];
  labels: ProfileLabel[];
  llmApiKeyId: string | null;
  llmModel: string | null;
  modelPoolId: string | null;
  autoRouterId: string | null;
  identityProviderId: string | null | undefined;
  environmentId: string | null | undefined;
  networkPolicy: AgentNetworkPolicy | null;
  runtimeNamespace: string | null;
  runtimeNodePool: string | null;
  knowledgeBaseIds: string[];
  connectorIds: string[];
  scope: AgentScope;
  passthroughHeaders: string[];
  githubActionsAccess: GitHubActionsAccess | null;
  subagentLoadBalancing: SubagentLoadBalancingConfig | null;
  runtime: AgentRuntimeConfig | null;
  runtimeOptions: AgentRuntimeOptionDraft[];
  toolExposureMode: ToolExposureMode;
  missingCredentialBehavior: MissingCredentialBehavior;
  accessAllTools: boolean;
  accessAllSubagents: boolean;
  progressiveSubagentLoading: boolean;
};

// Normalizes set-like id arrays (order-independent) so reselecting the same
// teams/knowledge bases/connectors in a different order isn't mistaken for an
// edit when comparing the pristine and current form snapshots.
/** A runtime's credentials without a declared Claude token: runs supply it. */
function withoutClaudeTokenCredential(
  credentials: AgentRuntimeConfig["credentials"],
): AgentRuntimeConfig["credentials"] {
  return (
    credentials?.filter(({ key }) => key !== "CLAUDE_CODE_OAUTH_TOKEN") ?? null
  );
}

/**
 * `runtime` with the lock, the Claude account and the Claude token
 * declaration that `saved` held, each as it was stored (absent stays
 * absent). Everything else `runtime` holds, edited or not, stays.
 */
function restoreOwnClaudeAccount(
  runtime: AgentRuntimeConfig,
  saved: AgentRuntimeConfig,
): AgentRuntimeConfig {
  const restored: AgentRuntimeConfig = { ...runtime };
  if (saved.accountLock === undefined) delete restored.accountLock;
  else restored.accountLock = saved.accountLock;
  const { authentication: _set, ...claudeSettings } = runtime.claudeCode ?? {};
  if (saved.claudeCode) {
    restored.claudeCode = {
      ...claudeSettings,
      authentication: saved.claudeCode.authentication,
    };
  } else {
    delete restored.claudeCode;
  }
  // Only the token declaration was taken out; credentials edited since stay.
  if (
    JSON.stringify(runtime.credentials ?? null) ===
    JSON.stringify(withoutClaudeTokenCredential(saved.credentials))
  ) {
    restored.credentials = saved.credentials;
  }
  return restored;
}

function buildAgentFormSnapshot(fields: AgentFormFields) {
  return {
    ...fields,
    assignedTeamIds: [...fields.assignedTeamIds].sort(),
    knowledgeBaseIds: [...fields.knowledgeBaseIds].sort(),
    connectorIds: [...fields.connectorIds].sort(),
  };
}

// The Custom knowledge picker draws from two tables into one list, so an id in
// it carries which table it came from. Ids from either are opaque to the picker
// and only ever routed back by prefix, so the strings need only be distinct.
const KNOWLEDGE_BASE_ID_PREFIX = "knowledge-base:";
const CONNECTOR_ID_PREFIX = "connector:";

// Both knowledge fields are empty until an org has a source, so both offer the
// same way out of that.
const KNOWLEDGE_CONNECTOR_CREATE_ACTION = {
  label: "Add a connector",
  href: "/knowledge/connectors",
};
