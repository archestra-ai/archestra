import type { archestraApiTypes } from "@archestra/shared";

type CatalogItem =
  archestraApiTypes.GetInternalMcpCatalogResponses["200"][number];

/** Catalog item with permissive defaults; overrides shallow-merged on top. */
export function makeCatalogItem(
  overrides: Partial<CatalogItem> = {},
): CatalogItem {
  return {
    id: "test-catalog",
    name: "test-catalog",
    toolPrefix: null,
    version: null,
    description: null,
    instructions: null,
    repository: null,
    installationCommand: null,
    requiresAuth: false,
    authDescription: null,
    authFields: null,
    serverType: "local",
    multitenant: false,
    deploymentName: null,
    dynamicConnectionMcpServerId: null,
    serverUrl: null,
    docsUrl: null,
    clientSecretId: null,
    localConfigSecretId: null,
    localConfig: null,
    desktopConfig: null,
    deploymentSpecYaml: null,
    userConfig: null,
    oauthConfig: null,
    enterpriseManagedConfig: null,
    awsIamConfig: null,
    workloadGrantConfig: null,
    icon: null,
    organizationId: null,
    authorId: null,
    createdByServiceAccountId: null,
    sharedEnvironmentIds: [],
    scope: "org",
    environmentId: null,
    clonedFrom: null,
    catalogReinstallRequired: false,
    catalogItemApprovalStatus: null,
    catalogItemApprovalReason: null,
    catalogItemApprovalReviewedBy: null,
    catalogItemApprovalReviewedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
    labels: [],
    teams: [],
    toolCount: 0,
    skillCount: 0,
    providesSkills: false,
    // The seeded viewer is an admin, who may do anything to any entry.
    effectiveActions: ["read", "use", "update", "delete", "manage-permissions"],
    ...overrides,
  };
}

export const catalogSeed: archestraApiTypes.GetInternalMcpCatalogResponses["200"] =
  [
    makeCatalogItem({
      id: "12345678-1234-4234-8234-123456789001",
      name: "filesystem",
      version: "1.0.0",
      description: "Read and write files on the local filesystem.",
      toolCount: 3,
    }),
    makeCatalogItem({
      id: "12345678-1234-4234-8234-123456789002",
      name: "github",
      version: "2.0.0",
      description:
        "Interact with GitHub repositories, issues, and pull requests.",
      requiresAuth: true,
      serverType: "remote",
      multitenant: true,
      toolCount: 8,
    }),
  ];
