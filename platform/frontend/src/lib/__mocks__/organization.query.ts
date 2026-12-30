/**
 * Jest-style mock for `@/lib/organization.query`, activated per test file by a bare
 * `vi.mock("@/lib/organization.query");`. Every hook is a bare `vi.fn()` — configure per
 * test via `vi.mocked(...)`. Query-key constants stay real (pure data).
 */
import { vi } from "vitest";

const actual = await vi.importActual<typeof import("@/lib/organization.query")>(
  "@/lib/organization.query",
);

export const appearanceKeys = actual.appearanceKeys;
export const organizationKeys = actual.organizationKeys;

export const useAppearanceSettings = vi.fn();
export const useInvitation = vi.fn();
export const useActiveOrganizationId = vi.fn();
export const useActiveMemberRole = vi.fn();
export const useIsGlobalAdmin = vi.fn();
export const useAcceptInvitation = vi.fn();
export const useInvitationsList = vi.fn();
export const useCancelInvitation = vi.fn();
export const useCreateInvitation = vi.fn();
// Defaults to "not loaded yet": many components read one setting from it
// (the IaC-managed label) without the test caring about the organization.
export const useOrganization = vi.fn(() => ({ data: undefined }));
export const useOrganizationWithImages = vi.fn();
export const useOrganizationDefaultModelSummary = vi.fn();
export const useOrganizationOnboardingStatus = vi.fn();
export const useUpdateAppearanceSettings = vi.fn();
export const useUpdateSecuritySettings = vi.fn();
export const useUpdateMcpSettings = vi.fn();
export const useUpdateSkillsSettings = vi.fn();
export const useUpdateAgentSettings = vi.fn();
export const useAgentRuntimeTiers = vi.fn();
export const useDefaultModelRuntimeDependents = vi.fn(() => ({
  data: { agents: [], hiddenBlockingCount: 0 },
}));
export const useSaveAgentRuntimeTiers = vi.fn();
export const useUpdateConnectionSettings = vi.fn();
export const useUpdateIntegrationSettings = vi.fn();
export const useUpdateDefaultEnvironment = vi.fn();
export const useUpdateKubernetesDefaults = vi.fn();
export const useDefaultEnvironment = vi.fn();
export const useUpdateAuthSettings = vi.fn();
export const useUpdateKnowledgeSettings = vi.fn();
export const useDropEmbeddingConfig = vi.fn();
export const useTestEmbeddingConnection = vi.fn();
export const useTestRerankerConnection = vi.fn();
export const useTestOcrConnection = vi.fn();
export const useKeywordRankingStatus = vi.fn();
export const useMemberSignupStatus = vi.fn();
export const useDeletePendingSignupMember = vi.fn();

export const useMcpRuntimeTiers = vi.fn(() => ({
  data: { tiers: [] },
  isPending: false,
}));
export const useSaveMcpRuntimeTiers = vi.fn(() => ({
  mutateAsync: vi.fn(),
  isPending: false,
}));
